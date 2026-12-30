// Go2-W C++17 原生高速二进制桥接插件（G2WB 协议，Apache-2.0，零商用风险）
// 特性：
// - stdout 严格隔离，避免 ROS 2 / CycloneDDS 日志污染二进制帧；
// - 后台线程 rclcpp::spin + O(1) 引用缓存，回调零编码零阻塞；
// - 点云 int16 量化（默认 2mm 精度，自适应大跨度防溢出）+ zlib level=1；
// - 20cm 体素增量去重：建图时只发增量 MSG_MAP_DELTA，前端本地 GPU 缓冲拼接；
// - 支持 stdin 控制指令：MODE health|mapping / VIDEO on|low|off / SNAPSHOT / QUIT。

#include <algorithm>
#include <array>
#include <atomic>
#include <chrono>
#include <cmath>
#include <csignal>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <fstream>
#include <iomanip>
#include <limits>
#include <mutex>
#include <sstream>
#include <string>
#include <thread>
#include <unistd.h>
#include <unordered_set>
#include <vector>

#include <zlib.h>
#include <opencv2/core.hpp>
#include <opencv2/imgcodecs.hpp>
#include <opencv2/imgproc.hpp>

#include <rclcpp/rclcpp.hpp>
#include <geometry_msgs/msg/twist.hpp>
#include <nav_msgs/msg/occupancy_grid.hpp>
#include <nav_msgs/msg/odometry.hpp>
#include <nav_msgs/msg/path.hpp>
#include <sensor_msgs/msg/image.hpp>
#include <sensor_msgs/msg/imu.hpp>
#include <sensor_msgs/msg/point_cloud2.hpp>
#include <std_msgs/msg/string.hpp>
#include <visualization_msgs/msg/marker.hpp>

#include <unitree_go/msg/low_state.hpp>
#include <unitree_go/msg/sport_mode_state.hpp>

namespace {

constexpr uint8_t MSG_TELEMETRY_JSON = 0x01;
constexpr uint8_t MSG_CLOUD_XT = 0x02;
constexpr uint8_t MSG_CLOUD_NEAR = 0x03;
constexpr uint8_t MSG_CLOUD_REG = 0x04;
constexpr uint8_t MSG_MAP_SNAPSHOT = 0x05;
constexpr uint8_t MSG_MAP_DELTA = 0x06;
constexpr uint8_t MSG_MAP_RESET = 0x07;
constexpr uint8_t MSG_IMAGE_COLOR = 0x08;
constexpr uint8_t MSG_IMAGE_DEPTH = 0x09;
constexpr uint8_t MSG_MAP_2D = 0x0A;

constexpr size_t MAX_IMU_BUF = 180;
constexpr size_t MAX_VOXEL_POINTS = 60000;
constexpr float VOXEL_RES = 0.20f;
constexpr float VOXEL_INV = 5.0f;

int g_out_fd = -1;
std::mutex g_write_mu;
std::atomic<bool> g_running{true};
std::atomic<int> g_mode{0};   // 0=health, 1=mapping
std::atomic<int> g_video{0};  // 0=auto, 1=on, 2=low, 3=off
std::atomic<bool> g_want_snapshot{false};

bool g_wireless = false;
pid_t g_init_ppid = 0;
std::unordered_set<std::string> g_disabled_set;
std::vector<std::string> g_disabled_sorted;

inline bool ch_enabled(const char* key) {
  return g_disabled_set.find(key) == g_disabled_set.end();
}

void parse_disabled_env() {
  g_disabled_set.clear();
  g_disabled_sorted.clear();
  const char* raw = std::getenv("GO2W_DISABLED");
  if (!raw || !*raw) return;
  std::string s(raw);
  size_t i = 0;
  while (i < s.size()) {
    size_t q1 = s.find('"', i);
    if (q1 == std::string::npos) break;
    size_t q2 = s.find('"', q1 + 1);
    if (q2 == std::string::npos) break;
    std::string tok = s.substr(q1 + 1, q2 - q1 - 1);
    if (!tok.empty() && g_disabled_set.insert(tok).second) {
      g_disabled_sorted.push_back(tok);
    }
    i = q2 + 1;
  }
  std::sort(g_disabled_sorted.begin(), g_disabled_sorted.end());
}

using Clock = std::chrono::steady_clock;

double now_wall_sec() {
  return std::chrono::duration<double>(std::chrono::system_clock::now().time_since_epoch()).count();
}

double now_mono_sec() {
  return std::chrono::duration<double>(Clock::now().time_since_epoch()).count();
}

bool write_all(int fd, const void* buf, size_t len) {
  const uint8_t* p = static_cast<const uint8_t*>(buf);
  size_t off = 0;
  while (off < len) {
    ssize_t n = ::write(fd, p + off, len - off);
    if (n > 0) {
      off += static_cast<size_t>(n);
    } else if (n < 0 && errno == EINTR) {
      continue;
    } else {
      return false;
    }
  }
  return true;
}

bool send_frame(uint8_t msg_type, const void* payload, uint32_t len) {
  if (g_out_fd < 0 || !g_running.load()) return false;
  uint8_t hdr[9];
  hdr[0] = 'G';
  hdr[1] = '2';
  hdr[2] = 'W';
  hdr[3] = 'B';
  hdr[4] = msg_type;
  std::memcpy(hdr + 5, &len, sizeof(uint32_t));
  std::lock_guard<std::mutex> lk(g_write_mu);
  if (!write_all(g_out_fd, hdr, sizeof(hdr))) {
    g_running.store(false);
    return false;
  }
  if (len > 0 && payload != nullptr) {
    if (!write_all(g_out_fd, payload, len)) {
      g_running.store(false);
      return false;
    }
  }
  return true;
}

bool send_frame(uint8_t msg_type, const std::vector<uint8_t>& buf) {
  return send_frame(msg_type, buf.data(), static_cast<uint32_t>(buf.size()));
}

inline void append_le(std::vector<uint8_t>& out, const void* p, size_t n) {
  const uint8_t* b = static_cast<const uint8_t*>(p);
  out.insert(out.end(), b, b + n);
}

bool zlib_compress_level1(const uint8_t* src, size_t src_len, std::vector<uint8_t>& dst) {
  uLongf bound = compressBound(static_cast<uLong>(src_len));
  dst.resize(bound);
  int ret = compress2(dst.data(), &bound, src, static_cast<uLong>(src_len), 1);
  if (ret != Z_OK) return false;
  dst.resize(bound);
  return true;
}

inline double fin(double v, double fallback = 0.0) {
  return std::isfinite(v) ? v : fallback;
}

std::string json_escape(const std::string& s) {
  std::string out;
  out.reserve(s.size() + 8);
  for (unsigned char c : s) {
    switch (c) {
      case '"': out += "\\\""; break;
      case '\\': out += "\\\\"; break;
      case '\b': out += "\\b"; break;
      case '\f': out += "\\f"; break;
      case '\n': out += "\\n"; break;
      case '\r': out += "\\r"; break;
      case '\t': out += "\\t"; break;
      default:
        if (c < 0x20) {
          char tmp[8];
          std::snprintf(tmp, sizeof(tmp), "\\u%04x", c);
          out += tmp;
        } else {
          out.push_back(static_cast<char>(c));
        }
    }
  }
  return out;
}

struct ImuSample {
  double t;
  double wx, wy, wz;
  double ax, ay, az;
};

struct OdomSample {
  double x, y, z, yaw, vx, vy, wz, t;
};

struct TelemetrySnapshot {
  bool valid = false;
  double roll = 0, pitch = 0, yaw = 0;
  int battery = 0, joint = 0, wheel = 0;
  std::array<int, 16> temps{};
};

struct SportSnapshot {
  bool valid = false;
  int mode = 0;
  std::array<float, 3> velocity{};
  float yaw_speed = 0.0f;
};

struct CmdVelSnapshot {
  bool valid = false;
  double vx = 0, vy = 0, wz = 0, t = 0;
};

struct Counts {
  uint32_t frames = 0;
  uint32_t xtCount = 0;
  uint32_t colorCount = 0;
  uint32_t depthCount = 0;
  uint32_t dogImuCount = 0;
  uint32_t wheelOdomCount = 0;
  uint32_t ekfOdomCount = 0;
  uint32_t regCount = 0;
  uint32_t octoCount = 0;
  uint32_t pathCount = 0;
  uint32_t cmdVelCount = 0;
};

struct SharedState {
  std::mutex mu;
  std::vector<ImuSample> radar;
  std::vector<ImuSample> body;
  std::vector<ImuSample> gemini;
  std::vector<ImuSample> dog_imu;
  Counts counts;
  TelemetrySnapshot telemetry;
  bool has_temps = false;
  SportSnapshot sport;
  bool has_wheel_odom = false;
  OdomSample wheel_odom{};
  bool has_ekf_odom = false;
  OdomSample ekf_odom{};
  double last_fastlio_mono = -10.0;
  double last_robot_z = 0.0;
  CmdVelSnapshot cmd_vel;
  bool has_bridge_status = false;
  std::string bridge_status;

  sensor_msgs::msg::PointCloud2::ConstSharedPtr latest_xt;
  sensor_msgs::msg::PointCloud2::ConstSharedPtr latest_near;
  sensor_msgs::msg::PointCloud2::ConstSharedPtr latest_reg;
  double last_reg_mono = -10.0;
  sensor_msgs::msg::Image::ConstSharedPtr latest_color;
  sensor_msgs::msg::Image::ConstSharedPtr latest_depth;
  visualization_msgs::msg::Marker::ConstSharedPtr latest_octo;
  double last_octo_mono = -10.0;
  nav_msgs::msg::OccupancyGrid::ConstSharedPtr latest_proj;
  double last_proj_mono = -10.0;
  nav_msgs::msg::Path::ConstSharedPtr latest_path;
};

SharedState g_st;

template <typename T>
void push_imu_capped(std::vector<T>& v, const T& s) {
  v.push_back(s);
  if (v.size() > MAX_IMU_BUF) {
    v.erase(v.begin(), v.begin() + (v.size() - MAX_IMU_BUF));
  }
}

bool parse_odom(const nav_msgs::msg::Odometry& m, OdomSample& out) {
  const auto& p = m.pose.pose.position;
  const auto& q = m.pose.pose.orientation;
  const auto& tw = m.twist.twist;
  double yaw = std::atan2(2.0 * (q.w * q.z + q.x * q.y), 1.0 - 2.0 * (q.y * q.y + q.z * q.z));
  double vals[7] = {p.x, p.y, p.z, yaw, tw.linear.x, tw.linear.y, tw.angular.z};
  for (double v : vals) {
    if (!std::isfinite(v)) return false;
  }
  out.x = vals[0];
  out.y = vals[1];
  out.z = vals[2];
  out.yaw = vals[3];
  out.vx = vals[4];
  out.vy = vals[5];
  out.wz = vals[6];
  out.t = now_wall_sec();
  return true;
}

inline int64_t pack_voxel_key(int32_t ix, int32_t iy, int32_t iz) {
  constexpr int64_t BIAS = 1LL << 20;  // ±1048576 格（±209km）
  int64_t x = static_cast<int64_t>(ix) + BIAS;
  int64_t y = static_cast<int64_t>(iy) + BIAS;
  int64_t z = static_cast<int64_t>(iz) + BIAS;
  return (x << 42) | ((y & 0x1FFFFFLL) << 21) | (z & 0x1FFFFFLL);
}

inline float read_f32(const uint8_t* p, bool swap_bytes) {
  uint32_t u;
  std::memcpy(&u, p, 4);
  if (swap_bytes) u = __builtin_bswap32(u);
  float f;
  std::memcpy(&f, &u, 4);
  return f;
}

void decode_pointcloud2(const sensor_msgs::msg::PointCloud2& msg,
                        size_t max_points,
                        std::vector<float>& out_xyz) {
  out_xyz.clear();
  int ox = -1, oy = -1, oz = -1;
  for (const auto& f : msg.fields) {
    if (f.datatype != sensor_msgs::msg::PointField::FLOAT32) continue;
    if (f.name == "x") ox = static_cast<int>(f.offset);
    else if (f.name == "y") oy = static_cast<int>(f.offset);
    else if (f.name == "z") oz = static_cast<int>(f.offset);
  }
  if (ox < 0 || oy < 0 || oz < 0 || msg.point_step < 12) return;
  const size_t total = static_cast<size_t>(msg.width) * static_cast<size_t>(msg.height);
  if (total == 0) return;
  const size_t max_off = static_cast<size_t>(std::max({ox, oy, oz})) + 4;
  if (max_off > msg.point_step) return;

  size_t step = 1;
  if (max_points > 0 && total > max_points) {
    step = (total + max_points - 1) / max_points;
  }

  const bool host_big = (
#if __BYTE_ORDER__ == __ORDER_BIG_ENDIAN__
      true
#else
      false
#endif
  );
  const bool swap_bytes = (msg.is_bigendian != host_big);
  const uint8_t* base = msg.data.data();
  const size_t data_size = msg.data.size();

  out_xyz.reserve(std::min(total / step + 1, max_points > 0 ? max_points : total) * 3);
  for (uint32_t row = 0; row < msg.height; ++row) {
    const size_t row_base = static_cast<size_t>(row) * msg.row_step;
    if (row_base >= data_size) break;
    for (uint32_t col = 0; col < msg.width; col += static_cast<uint32_t>(step)) {
      const size_t p_off = row_base + static_cast<size_t>(col) * msg.point_step;
      if (p_off + max_off > data_size) break;
      float x = read_f32(base + p_off + ox, swap_bytes);
      float y = read_f32(base + p_off + oy, swap_bytes);
      float z = read_f32(base + p_off + oz, swap_bytes);
      if (!std::isfinite(x) || !std::isfinite(y) || !std::isfinite(z)) continue;
      if (x == 0.0f && y == 0.0f && z == 0.0f) continue;
      out_xyz.push_back(x);
      out_xyz.push_back(y);
      out_xyz.push_back(z);
    }
  }
}

void encode_cloud_quantized(const std::vector<float>& xyz,
                            uint8_t source_code,
                            std::vector<uint8_t>& out_payload) {
  out_payload.clear();
  const uint32_t count = static_cast<uint32_t>(xyz.size() / 3);
  if (count == 0) return;

  float min_x = xyz[0], max_x = xyz[0];
  float min_y = xyz[1], max_y = xyz[1];
  float min_z = xyz[2], max_z = xyz[2];
  for (uint32_t i = 1; i < count; ++i) {
    float x = xyz[i * 3], y = xyz[i * 3 + 1], z = xyz[i * 3 + 2];
    if (x < min_x) min_x = x; if (x > max_x) max_x = x;
    if (y < min_y) min_y = y; if (y > max_y) max_y = y;
    if (z < min_z) min_z = z; if (z > max_z) max_z = z;
  }
  float ox = 0.5f * (min_x + max_x);
  float oy = 0.5f * (min_y + max_y);
  float oz = 0.5f * (min_z + max_z);
  float half = std::max({max_x - ox, max_y - oy, max_z - oz});
  float scale = (half > 60.0f) ? (half / 32000.0f) : 0.002f;
  if (!std::isfinite(scale) || scale <= 0.0f) scale = 0.002f;
  const float inv = 1.0f / scale;

  std::vector<int16_t> q(count * 3);
  for (uint32_t i = 0; i < count; ++i) {
    float dx = std::clamp((xyz[i * 3] - ox) * inv, -32767.0f, 32767.0f);
    float dy = std::clamp((xyz[i * 3 + 1] - oy) * inv, -32767.0f, 32767.0f);
    float dz = std::clamp((xyz[i * 3 + 2] - oz) * inv, -32767.0f, 32767.0f);
    q[i * 3] = static_cast<int16_t>(std::lrintf(dx));
    q[i * 3 + 1] = static_cast<int16_t>(std::lrintf(dy));
    q[i * 3 + 2] = static_cast<int16_t>(std::lrintf(dz));
  }

  const uint8_t* raw = reinterpret_cast<const uint8_t*>(q.data());
  const size_t raw_len = q.size() * sizeof(int16_t);
  std::vector<uint8_t> zbuf;
  bool use_zlib = (raw_len >= 256) && zlib_compress_level1(raw, raw_len, zbuf) && (zbuf.size() < raw_len);

  uint8_t flags = static_cast<uint8_t>((use_zlib ? 1 : 0) | ((source_code & 0x07) << 1));
  out_payload.reserve(21 + (use_zlib ? zbuf.size() : raw_len));
  out_payload.push_back(flags);
  append_le(out_payload, &ox, 4);
  append_le(out_payload, &oy, 4);
  append_le(out_payload, &oz, 4);
  append_le(out_payload, &scale, 4);
  append_le(out_payload, &count, 4);
  if (use_zlib) {
    out_payload.insert(out_payload.end(), zbuf.begin(), zbuf.end());
  } else {
    out_payload.insert(out_payload.end(), raw, raw + raw_len);
  }
}

bool encode_image_jpeg(const sensor_msgs::msg::Image& msg,
                       bool low_profile,
                       std::vector<uint8_t>& out_jpg) {
  out_jpg.clear();
  if (msg.width == 0 || msg.height == 0 || msg.data.empty()) return false;
  cv::Mat out;
  if (msg.encoding == "rgb8" || msg.encoding == "bgr8") {
    cv::Mat src(static_cast<int>(msg.height), static_cast<int>(msg.width), CV_8UC3,
                const_cast<uint8_t*>(msg.data.data()), static_cast<size_t>(msg.step));
    cv::Size target = low_profile ? cv::Size(320, 180)
                                  : (g_wireless ? cv::Size(480, 270) : cv::Size(640, 360));
    cv::resize(src, out, target, 0, 0, cv::INTER_AREA);
    if (msg.encoding == "rgb8") {
      cv::cvtColor(out, out, cv::COLOR_RGB2BGR);
    }
  } else if (msg.encoding == "16UC1" || msg.encoding == "mono16") {
    cv::Mat depth_raw(static_cast<int>(msg.height), static_cast<int>(msg.width), CV_16UC1,
                      const_cast<uint8_t*>(msg.data.data()), static_cast<size_t>(msg.step));
    cv::Mat depth_small;
    int div = low_profile ? 3 : 2;
    cv::resize(depth_raw, depth_small,
               cv::Size(std::max(1, static_cast<int>(msg.width) / div),
                        std::max(1, static_cast<int>(msg.height) / div)),
               0, 0, cv::INTER_NEAREST);
    cv::Mat u8;
    depth_small.convertTo(u8, CV_8UC1, 255.0 / 6000.0);
    cv::Mat inv = 255 - u8;
    cv::applyColorMap(inv, out, cv::COLORMAP_JET);
    out.setTo(cv::Scalar(0, 0, 0), depth_small == 0);
  } else {
    return false;
  }
  int q = low_profile ? 62 : (g_wireless ? 72 : 78);
  std::vector<int> params = {cv::IMWRITE_JPEG_QUALITY, q};
  return cv::imencode(".jpg", out, out_jpg, params);
}

bool encode_map2d_binary(int w, int h, float res, float ox, float oy,
                         uint8_t source_code,
                         const uint8_t* raw_data, size_t raw_len,
                         std::vector<uint8_t>& out_payload) {
  out_payload.clear();
  if (w <= 0 || h <= 0 || w > 65535 || h > 65535 || raw_len != static_cast<size_t>(w) * h) return false;
  if (!std::isfinite(res) || res <= 0.0f) return false;
  std::vector<uint8_t> zbuf;
  if (!zlib_compress_level1(raw_data, raw_len, zbuf)) return false;
  uint16_t wu = static_cast<uint16_t>(w);
  uint16_t hu = static_cast<uint16_t>(h);
  out_payload.reserve(17 + zbuf.size());
  append_le(out_payload, &wu, 2);
  append_le(out_payload, &hu, 2);
  append_le(out_payload, &res, 4);
  append_le(out_payload, &ox, 4);
  append_le(out_payload, &oy, 4);
  out_payload.push_back(source_code);
  out_payload.insert(out_payload.end(), zbuf.begin(), zbuf.end());
  return true;
}

bool project_points_to_map2d(const std::vector<float>& xyz, double robot_z,
                             uint8_t source_code, std::vector<uint8_t>& out_payload) {
  const size_t n = xyz.size() / 3;
  if (n == 0) return false;
  float min_x = std::numeric_limits<float>::max();
  float min_y = std::numeric_limits<float>::max();
  float max_x = std::numeric_limits<float>::lowest();
  float max_y = std::numeric_limits<float>::lowest();
  size_t valid = 0;
  for (size_t i = 0; i < n; ++i) {
    float x = xyz[i * 3], y = xyz[i * 3 + 1], z = xyz[i * 3 + 2];
    if (!std::isfinite(x) || !std::isfinite(y) || !std::isfinite(z)) continue;
    if (std::fabs(x) >= 60.0f || std::fabs(y) >= 60.0f) continue;
    if (z <= robot_z - 0.8 || z >= robot_z + 2.2) continue;
    min_x = std::min(min_x, x); max_x = std::max(max_x, x);
    min_y = std::min(min_y, y); max_y = std::max(max_y, y);
    ++valid;
  }
  if (valid == 0) return false;

  float res = 0.20f;
  min_x = std::floor((min_x - 1.0f) / res) * res;
  min_y = std::floor((min_y - 1.0f) / res) * res;
  max_x = std::ceil((max_x + 1.0f) / res) * res;
  max_y = std::ceil((max_y + 1.0f) / res) * res;
  int w = static_cast<int>(std::lround((max_x - min_x) / res));
  int h = static_cast<int>(std::lround((max_y - min_y) / res));
  if (w <= 0 || h <= 0) return false;
  while (static_cast<int64_t>(w) * h > 160000) {
    res *= 1.5f;
    w = static_cast<int>(std::ceil((max_x - min_x) / res));
    h = static_cast<int>(std::ceil((max_y - min_y) / res));
  }
  std::vector<int8_t> grid(static_cast<size_t>(w) * h, -1);
  for (size_t i = 0; i < n; ++i) {
    float x = xyz[i * 3], y = xyz[i * 3 + 1], z = xyz[i * 3 + 2];
    if (!std::isfinite(x) || !std::isfinite(y) || !std::isfinite(z)) continue;
    if (std::fabs(x) >= 60.0f || std::fabs(y) >= 60.0f) continue;
    double dz = z - robot_z;
    if (dz <= -0.8 || dz >= 2.2) continue;
    int ix = std::clamp(static_cast<int>((x - min_x) / res), 0, w - 1);
    int iy = std::clamp(static_cast<int>((y - min_y) / res), 0, h - 1);
    size_t idx = static_cast<size_t>(iy) * w + ix;
    if (dz <= -0.10) {
      if (grid[idx] != 100) grid[idx] = 0;
    } else if (dz < 1.80) {
      grid[idx] = 100;
    }
  }
  return encode_map2d_binary(w, h, res, min_x, min_y, source_code,
                             reinterpret_cast<const uint8_t*>(grid.data()), grid.size(), out_payload);
}

void stdin_control_loop() {
  char line[256];
  while (g_running.load() && std::fgets(line, sizeof(line), stdin) != nullptr) {
    std::string s(line);
    while (!s.empty() && (s.back() == '\n' || s.back() == '\r' || s.back() == ' ' || s.back() == '\t')) {
      s.pop_back();
    }
    if (s == "MODE mapping") {
      g_mode.store(1);
    } else if (s == "MODE health") {
      g_mode.store(0);
    } else if (s == "VIDEO on") {
      g_video.store(1);
    } else if (s == "VIDEO low") {
      g_video.store(2);
    } else if (s == "VIDEO off") {
      g_video.store(3);
    } else if (s == "VIDEO auto") {
      g_video.store(0);
    } else if (s == "SNAPSHOT") {
      g_want_snapshot.store(true);
    } else if (s == "QUIT") {
      g_running.store(false);
      break;
    }
  }
}

void tune_cyclonedds_wireless() {
  const char* wl = std::getenv("GO2W_WIRELESS");
  g_wireless = (wl != nullptr && std::strcmp(wl, "1") == 0);
  if (!g_wireless) return;
  const char* uri = std::getenv("CYCLONEDDS_URI");
  if (!uri || std::strcmp(uri, "file:///home/unitree/cyclonedds_ws/cyclonedds.xml") != 0) return;
  std::ifstream ifs(uri + 7);
  if (!ifs.is_open()) return;
  std::stringstream ss;
  ss << ifs.rdbuf();
  std::string xml = ss.str();
  if (xml.find("<SocketReceiveBufferSize") == std::string::npos) {
    auto pos = xml.find("<Internal>");
    if (pos != std::string::npos) {
      xml.insert(pos + std::strlen("<Internal>"), "<SocketReceiveBufferSize min=\"32MB\"/>");
      setenv("CYCLONEDDS_URI", xml.c_str(), 1);
    }
  }
}

std::string build_telemetry_json(const std::vector<ImuSample>& radar,
                                 const std::vector<ImuSample>& body,
                                 const std::vector<ImuSample>& gemini,
                                 const std::vector<ImuSample>& dog_imu,
                                 const Counts& c,
                                 const TelemetrySnapshot& tel,
                                 bool has_temps,
                                 const SportSnapshot& sport,
                                 bool has_wheel, const OdomSample& wheel,
                                 bool has_ekf, const OdomSample& ekf,
                                 const CmdVelSnapshot& cmd,
                                 bool has_bridge, const std::string& bridge,
                                 const std::vector<std::array<double, 2>>* planned_path,
                                 int mode_val, int video_val) {
  std::ostringstream os;
  os << std::setprecision(6);

  auto write_imu = [&](const char* key, const std::vector<ImuSample>& arr) {
    os << '"' << key << "\":[";
    for (size_t i = 0; i < arr.size(); ++i) {
      const auto& s = arr[i];
      if (i) os << ',';
      os << '[' << std::fixed << std::setprecision(4) << fin(s.t) << ','
         << std::setprecision(5) << fin(s.wx) << ',' << fin(s.wy) << ',' << fin(s.wz) << ','
         << fin(s.ax) << ',' << fin(s.ay) << ',' << fin(s.az) << ']';
    }
    os << ']';
  };

  os << '{';
  os << "\"channels\":[";
  for (size_t i = 0; i < g_disabled_sorted.size(); ++i) {
    if (i) os << ',';
    os << '"' << json_escape(g_disabled_sorted[i]) << '"';
  }
  os << ']';
  if (ch_enabled("radar")) { os << ','; write_imu("radar", radar); }
  if (ch_enabled("body")) { os << ','; write_imu("body", body); }
  if (ch_enabled("gemini")) { os << ','; write_imu("gemini", gemini); }
  if (ch_enabled("dogImu")) { os << ','; write_imu("dogImu", dog_imu); }
  if (ch_enabled("cloud")) os << ",\"frames\":" << c.frames;
  if (ch_enabled("xt")) os << ",\"xtCount\":" << c.xtCount;
  if (ch_enabled("color")) os << ",\"colorCount\":" << c.colorCount;
  if (ch_enabled("depth")) os << ",\"depthCount\":" << c.depthCount;
  if (ch_enabled("dogImu")) os << ",\"dogImuCount\":" << c.dogImuCount;
  if (ch_enabled("wheelOdom")) os << ",\"wheelOdomCount\":" << c.wheelOdomCount;
  if (ch_enabled("ekfOdom")) os << ",\"ekfOdomCount\":" << c.ekfOdomCount;
  if (ch_enabled("reg")) os << ",\"regCount\":" << c.regCount;
  if (ch_enabled("octomap")) os << ",\"octoCount\":" << c.octoCount;
  if (ch_enabled("plannedPath")) os << ",\"pathCount\":" << c.pathCount;
  if (ch_enabled("cmdVel")) os << ",\"cmdVelCount\":" << c.cmdVelCount;

  if (ch_enabled("body") && tel.valid) {
    os << std::fixed << std::setprecision(3)
       << ",\"telemetry\":{\"roll\":" << fin(tel.roll)
       << ",\"pitch\":" << fin(tel.pitch)
       << ",\"yaw\":" << fin(tel.yaw)
       << ",\"battery\":" << tel.battery
       << ",\"joint\":" << tel.joint
       << ",\"wheel\":" << tel.wheel << '}';
  }
  if (ch_enabled("body") && has_temps) {
    os << ",\"temps\":[";
    for (size_t i = 0; i < tel.temps.size(); ++i) {
      if (i) os << ',';
      os << tel.temps[i];
    }
    os << ']';
  }
  if (ch_enabled("sport") && sport.valid) {
    os << std::fixed << std::setprecision(4)
       << ",\"sport\":{\"mode\":" << sport.mode
       << ",\"velocity\":[" << fin(sport.velocity[0]) << ',' << fin(sport.velocity[1]) << ',' << fin(sport.velocity[2]) << ']'
       << ",\"yawSpeed\":" << fin(sport.yaw_speed) << '}';
  }
  auto write_odom = [&](const char* key, const OdomSample& o) {
    os << std::fixed << std::setprecision(4)
       << ",\"" << key << "\":{\"x\":" << fin(o.x) << ",\"y\":" << fin(o.y)
       << ",\"z\":" << fin(o.z) << ",\"yaw\":" << fin(o.yaw)
       << ",\"vx\":" << fin(o.vx) << ",\"vy\":" << fin(o.vy)
       << ",\"wz\":" << fin(o.wz) << ",\"t\":" << std::setprecision(3) << fin(o.t) << '}';
  };
  if (ch_enabled("wheelOdom") && has_wheel) write_odom("wheelOdom", wheel);
  if (ch_enabled("ekfOdom") && has_ekf) write_odom("ekfOdom", ekf);
  if (ch_enabled("cmdVel") && cmd.valid) {
    os << std::fixed << std::setprecision(3)
       << ",\"cmdVel\":{\"vx\":" << fin(cmd.vx) << ",\"vy\":" << fin(cmd.vy)
       << ",\"wz\":" << fin(cmd.wz) << ",\"t\":" << fin(cmd.t) << '}';
  }
  if (ch_enabled("bridgeStatus") && has_bridge) {
    os << ",\"bridgeStatus\":\"" << json_escape(bridge) << '"';
  }
  if (ch_enabled("plannedPath") && planned_path != nullptr) {
    os << ",\"plannedPath\":[";
    for (size_t i = 0; i < planned_path->size(); ++i) {
      if (i) os << ',';
      os << std::fixed << std::setprecision(3) << '[' << (*planned_path)[i][0] << ',' << (*planned_path)[i][1] << ']';
    }
    os << ']';
  }

  const char* v_str = (video_val == 1) ? "on" : (video_val == 2) ? "low" : (video_val == 3) ? "off" : "auto";
  os << ",\"mode\":\"" << (mode_val == 1 ? "mapping" : "health")
     << "\",\"video\":\"" << v_str
     << "\",\"engine\":\"cpp_bin\"}";
  return os.str();
}

}  // namespace

int main(int argc, char** argv) {
  // 严格隔离 stdout，防止 ROS 2 / CycloneDDS 日志破坏二进制帧
  g_out_fd = ::dup(STDOUT_FILENO);
  if (g_out_fd < 0) return 1;
  ::dup2(STDERR_FILENO, STDOUT_FILENO);
  std::signal(SIGPIPE, SIG_IGN);

  g_init_ppid = ::getppid();
  parse_disabled_env();
  cv::setNumThreads(1);
  tune_cyclonedds_wireless();

  rclcpp::init(argc, argv);
  auto node = rclcpp::Node::make_shared("go2w_fast_bridge");

  auto sensor_qos = rclcpp::SensorDataQoS();
  auto latest_qos = rclcpp::SensorDataQoS().keep_last(1);
  auto reliable_qos = rclcpp::QoS(rclcpp::KeepLast(10)).reliable();
  auto latched_qos = rclcpp::QoS(rclcpp::KeepLast(1)).reliable().transient_local();

  std::vector<rclcpp::SubscriptionBase::SharedPtr> subs;
  if (ch_enabled("body")) {
  subs.push_back(node->create_subscription<unitree_go::msg::LowState>(
      "/lf/lowstate", sensor_qos, [](unitree_go::msg::LowState::ConstSharedPtr m) {
        TelemetrySnapshot tel;
        tel.valid = true;
        constexpr double RAD2DEG = 57.29577951308232;
        tel.roll = m->imu_state.rpy[0] * RAD2DEG;
        tel.pitch = m->imu_state.rpy[1] * RAD2DEG;
        tel.yaw = m->imu_state.rpy[2] * RAD2DEG;
        tel.battery = static_cast<int>(m->bms_state.soc);
        int jmax = -999, wmax = -999;
        for (size_t i = 0; i < 16; ++i) {
          int t = static_cast<int>(m->motor_state[i].temperature);
          tel.temps[i] = t;
          if (i < 12) jmax = std::max(jmax, t);
          else wmax = std::max(wmax, t);
        }
        tel.joint = jmax;
        tel.wheel = wmax;
        ImuSample s{
            now_wall_sec(),
            m->imu_state.gyroscope[0], m->imu_state.gyroscope[1], m->imu_state.gyroscope[2],
            m->imu_state.accelerometer[0], m->imu_state.accelerometer[1], m->imu_state.accelerometer[2],
        };
        std::lock_guard<std::mutex> lk(g_st.mu);
        push_imu_capped(g_st.body, s);
        g_st.telemetry = tel;
        g_st.has_temps = true;
      }));
  }

  if (ch_enabled("sport")) {
  subs.push_back(node->create_subscription<unitree_go::msg::SportModeState>(
      "/lf/sportmodestate", sensor_qos, [](unitree_go::msg::SportModeState::ConstSharedPtr m) {
        SportSnapshot sp;
        sp.valid = true;
        sp.mode = static_cast<int>(m->mode);
        sp.velocity = {m->velocity[0], m->velocity[1], m->velocity[2]};
        sp.yaw_speed = m->yaw_speed;
        std::lock_guard<std::mutex> lk(g_st.mu);
        g_st.sport = sp;
      }));
  }

  if (ch_enabled("radar")) {
  subs.push_back(node->create_subscription<sensor_msgs::msg::Imu>(
      "/utlidar/imu", sensor_qos, [](sensor_msgs::msg::Imu::ConstSharedPtr m) {
        double ts = m->header.stamp.sec + m->header.stamp.nanosec * 1e-9;
        ImuSample s{ts, m->angular_velocity.x, m->angular_velocity.y, m->angular_velocity.z,
                    m->linear_acceleration.x, m->linear_acceleration.y, m->linear_acceleration.z};
        std::lock_guard<std::mutex> lk(g_st.mu);
        push_imu_capped(g_st.radar, s);
      }));
  }

  if (ch_enabled("wheelOdom")) {
  subs.push_back(node->create_subscription<nav_msgs::msg::Odometry>(
      "/go2w/odom", sensor_qos, [](nav_msgs::msg::Odometry::ConstSharedPtr m) {
        OdomSample o;
        if (!parse_odom(*m, o)) return;
        std::lock_guard<std::mutex> lk(g_st.mu);
        g_st.wheel_odom = o;
        g_st.has_wheel_odom = true;
        g_st.counts.wheelOdomCount++;
      }));
  }

  if (ch_enabled("ekfOdom")) {
  subs.push_back(node->create_subscription<nav_msgs::msg::Odometry>(
      "/odometry/filtered", latest_qos, [](nav_msgs::msg::Odometry::ConstSharedPtr m) {
        // EKF 静止时易积分漂移，仅在 FAST-LIO2 /Odometry 断流 > 2.0s 时回退使用
        OdomSample o;
        bool ok = parse_odom(*m, o);
        double now = now_mono_sec();
        std::lock_guard<std::mutex> lk(g_st.mu);
        g_st.counts.ekfOdomCount++;
        if (ok && (now - g_st.last_fastlio_mono > 2.0)) {
          g_st.last_robot_z = o.z;
          g_st.ekf_odom = o;
          g_st.has_ekf_odom = true;
        }
      }));

  subs.push_back(node->create_subscription<nav_msgs::msg::Odometry>(
      "/Odometry", sensor_qos, [](nav_msgs::msg::Odometry::ConstSharedPtr m) {
        // 主定位源：FAST-LIO2 /Odometry（有激光几何约束，静止稳定不漂移）
        OdomSample o;
        if (!parse_odom(*m, o)) return;
        double now = now_mono_sec();
        std::lock_guard<std::mutex> lk(g_st.mu);
        g_st.last_fastlio_mono = now;
        g_st.last_robot_z = o.z;
        g_st.ekf_odom = o;
        g_st.has_ekf_odom = true;
        g_st.counts.ekfOdomCount++;
      }));
  }

  if (ch_enabled("dogImu")) {
  subs.push_back(node->create_subscription<sensor_msgs::msg::Imu>(
      "/dog_imu_raw", sensor_qos, [](sensor_msgs::msg::Imu::ConstSharedPtr m) {
        double ts = m->header.stamp.sec + m->header.stamp.nanosec * 1e-9;
        if (ts <= 0.0 || !std::isfinite(ts)) ts = now_wall_sec();
        ImuSample s{ts, m->angular_velocity.x, m->angular_velocity.y, m->angular_velocity.z,
                    m->linear_acceleration.x, m->linear_acceleration.y, m->linear_acceleration.z};
        std::lock_guard<std::mutex> lk(g_st.mu);
        push_imu_capped(g_st.dog_imu, s);
        g_st.counts.dogImuCount++;
      }));
  }

  if (ch_enabled("gemini")) {
  subs.push_back(node->create_subscription<sensor_msgs::msg::Imu>(
      "/camera/gyro_accel/sample", sensor_qos, [](sensor_msgs::msg::Imu::ConstSharedPtr m) {
        double ts = m->header.stamp.sec + m->header.stamp.nanosec * 1e-9;
        ImuSample s{ts, m->angular_velocity.x, m->angular_velocity.y, m->angular_velocity.z,
                    m->linear_acceleration.x, m->linear_acceleration.y, m->linear_acceleration.z};
        std::lock_guard<std::mutex> lk(g_st.mu);
        push_imu_capped(g_st.gemini, s);
      }));
  }

  if (ch_enabled("cmdVel")) {
  subs.push_back(node->create_subscription<geometry_msgs::msg::Twist>(
      "/cmd_vel", reliable_qos, [](geometry_msgs::msg::Twist::ConstSharedPtr m) {
        double vx = m->linear.x, vy = m->linear.y, wz = m->angular.z;
        if (!std::isfinite(vx) || !std::isfinite(vy) || !std::isfinite(wz)) return;
        std::lock_guard<std::mutex> lk(g_st.mu);
        g_st.cmd_vel = {true, vx, vy, wz, now_wall_sec()};
        g_st.counts.cmdVelCount++;
      }));
  }

  if (ch_enabled("plannedPath")) {
  subs.push_back(node->create_subscription<nav_msgs::msg::Path>(
      "/planned_path", reliable_qos, [](nav_msgs::msg::Path::ConstSharedPtr m) {
        std::lock_guard<std::mutex> lk(g_st.mu);
        g_st.latest_path = m;
        g_st.counts.pathCount++;
      }));
  }

  if (ch_enabled("bridgeStatus")) {
  subs.push_back(node->create_subscription<std_msgs::msg::String>(
      "/go2w_nav/cmd_vel_bridge/status", reliable_qos, [](std_msgs::msg::String::ConstSharedPtr m) {
        std::lock_guard<std::mutex> lk(g_st.mu);
        g_st.bridge_status = m->data.substr(0, 240);
        g_st.has_bridge_status = true;
      }));
  }

  if (ch_enabled("map2d")) {
  subs.push_back(node->create_subscription<nav_msgs::msg::OccupancyGrid>(
      "/projected_map", latched_qos, [](nav_msgs::msg::OccupancyGrid::ConstSharedPtr m) {
        double now = now_mono_sec();
        std::lock_guard<std::mutex> lk(g_st.mu);
        g_st.latest_proj = m;
        g_st.last_proj_mono = now;
      }));
  }

  if (ch_enabled("octomap")) {
  subs.push_back(node->create_subscription<visualization_msgs::msg::Marker>(
      "/octomap_occupied_markers", latched_qos, [](visualization_msgs::msg::Marker::ConstSharedPtr m) {
        double now = now_mono_sec();
        std::lock_guard<std::mutex> lk(g_st.mu);
        g_st.latest_octo = m;
        g_st.last_octo_mono = now;
        g_st.counts.octoCount++;
      }));
  }

  if (ch_enabled("xt")) {
  subs.push_back(node->create_subscription<sensor_msgs::msg::PointCloud2>(
      "/unitree/slam_lidar/points", latest_qos, [](sensor_msgs::msg::PointCloud2::ConstSharedPtr m) {
        std::lock_guard<std::mutex> lk(g_st.mu);
        g_st.latest_xt = m;
        g_st.counts.xtCount++;
      }));
  }

  if (ch_enabled("color")) {
  subs.push_back(node->create_subscription<sensor_msgs::msg::Image>(
      "/camera/color/image_raw", latest_qos, [](sensor_msgs::msg::Image::ConstSharedPtr m) {
        std::lock_guard<std::mutex> lk(g_st.mu);
        g_st.latest_color = m;
        g_st.counts.colorCount++;
      }));
  }

  if (ch_enabled("depth")) {
  subs.push_back(node->create_subscription<sensor_msgs::msg::Image>(
      "/camera/depth/image_raw", latest_qos, [](sensor_msgs::msg::Image::ConstSharedPtr m) {
        std::lock_guard<std::mutex> lk(g_st.mu);
        g_st.latest_depth = m;
        g_st.counts.depthCount++;
      }));
  }

  if (ch_enabled("cloud")) {
  subs.push_back(node->create_subscription<sensor_msgs::msg::PointCloud2>(
      "/utlidar/cloud", latest_qos, [](sensor_msgs::msg::PointCloud2::ConstSharedPtr m) {
        std::lock_guard<std::mutex> lk(g_st.mu);
        g_st.latest_near = m;
        g_st.counts.frames++;
      }));
  }

  if (ch_enabled("reg")) {
  subs.push_back(node->create_subscription<sensor_msgs::msg::PointCloud2>(
      "/cloud_registered", latest_qos, [](sensor_msgs::msg::PointCloud2::ConstSharedPtr m) {
        double now = now_mono_sec();
        std::lock_guard<std::mutex> lk(g_st.mu);
        g_st.latest_reg = m;
        g_st.last_reg_mono = now;
        g_st.counts.regCount++;
      }));
  }

  std::thread spin_thread([&]() {
    rclcpp::executors::SingleThreadedExecutor exec;
    exec.add_node(node);
    while (g_running.load() && rclcpp::ok()) {
      exec.spin_once(std::chrono::milliseconds(50));
    }
  });
  std::thread ctrl_thread(stdin_control_loop);

  std::vector<float> tmp_xyz, delta_xyz, voxel_xyz, octo_xyz;
  std::unordered_set<int64_t> voxel_keys;
  voxel_keys.reserve(MAX_VOXEL_POINTS + 1024);
  std::vector<uint8_t> payload, map2d_proj_buf;
  bool has_proj_map = false;
  bool proj_dirty = false;
  bool octo_dirty = false;

  double next_xt = 0.0, next_video = 0.0, next_reg = 0.0, next_map2d = 0.0;
  double last_octo_snap = 0.0;

  while (g_running.load() && rclcpp::ok()) {
    if (::getppid() != g_init_ppid) break;
    const int mode = g_mode.load();
    const int vmode = g_video.load();
    const int sleep_ms = (mode == 1) ? 120 : (g_wireless ? 150 : 100);
    std::this_thread::sleep_for(std::chrono::milliseconds(sleep_ms));
    const double now = now_mono_sec();

    // 锁内极速 swap 引用
    std::vector<ImuSample> s_radar, s_body, s_gemini, s_dog_imu;
    Counts s_counts;
    TelemetrySnapshot s_tel;
    bool s_has_temps = false;
    SportSnapshot s_sport;
    bool s_has_wheel = false, s_has_ekf = false;
    OdomSample s_wheel{}, s_ekf{};
    CmdVelSnapshot s_cmd;
    bool s_has_bridge = false;
    std::string s_bridge;
    double s_robot_z = 0.0, s_reg_mono = -10.0, s_octo_mono = -10.0, s_proj_mono = -10.0;
    sensor_msgs::msg::PointCloud2::ConstSharedPtr m_xt, m_near, m_reg;
    sensor_msgs::msg::Image::ConstSharedPtr m_color, m_depth;
    visualization_msgs::msg::Marker::ConstSharedPtr m_octo;
    nav_msgs::msg::OccupancyGrid::ConstSharedPtr m_proj;
    nav_msgs::msg::Path::ConstSharedPtr m_path;
    {
      std::lock_guard<std::mutex> lk(g_st.mu);
      s_radar.swap(g_st.radar);
      s_body.swap(g_st.body);
      s_gemini.swap(g_st.gemini);
      s_dog_imu.swap(g_st.dog_imu);
      s_counts = g_st.counts;
      g_st.counts = Counts{};
      s_tel = g_st.telemetry; g_st.telemetry.valid = false;
      s_has_temps = g_st.has_temps; g_st.has_temps = false;
      s_sport = g_st.sport; g_st.sport.valid = false;
      s_has_wheel = g_st.has_wheel_odom; s_wheel = g_st.wheel_odom; g_st.has_wheel_odom = false;
      s_has_ekf = g_st.has_ekf_odom; s_ekf = g_st.ekf_odom; g_st.has_ekf_odom = false;
      s_cmd = g_st.cmd_vel; g_st.cmd_vel.valid = false;
      s_has_bridge = g_st.has_bridge_status; s_bridge.swap(g_st.bridge_status); g_st.has_bridge_status = false;
      s_robot_z = g_st.last_robot_z;
      s_reg_mono = g_st.last_reg_mono;
      s_octo_mono = g_st.last_octo_mono;
      s_proj_mono = g_st.last_proj_mono;
      m_xt.swap(g_st.latest_xt);
      m_near.swap(g_st.latest_near);
      m_reg.swap(g_st.latest_reg);
      m_color.swap(g_st.latest_color);
      m_depth.swap(g_st.latest_depth);
      m_octo.swap(g_st.latest_octo);
      m_proj.swap(g_st.latest_proj);
      m_path.swap(g_st.latest_path);
    }

    // 1) 轻量遥测 JSON（每轮必发，保证位姿与心跳顺滑）
    std::vector<std::array<double, 2>> path_pts;
    const std::vector<std::array<double, 2>>* path_ptr = nullptr;
    if (m_path) {
      const size_t pn = m_path->poses.size();
      if (pn > 0) {
        size_t step = std::max<size_t>(1, (pn + 399) / 400);
        path_pts.reserve(pn / step + 2);
        for (size_t i = 0; i < pn; i += step) {
          const auto& p = m_path->poses[i].pose.position;
          if (std::isfinite(p.x) && std::isfinite(p.y)) {
            path_pts.push_back({p.x, p.y});
          }
        }
        const auto& last = m_path->poses.back().pose.position;
        if (!path_pts.empty() && std::isfinite(last.x) && std::isfinite(last.y)) {
          if (path_pts.back()[0] != last.x || path_pts.back()[1] != last.y) {
            path_pts.push_back({last.x, last.y});
          }
        }
      }
      path_ptr = &path_pts;
    }
    std::string j = build_telemetry_json(s_radar, s_body, s_gemini, s_dog_imu, s_counts, s_tel, s_has_temps,
                                         s_sport, s_has_wheel, s_wheel, s_has_ekf, s_ekf,
                                         s_cmd, s_has_bridge, s_bridge, path_ptr, mode, vmode);
    send_frame(MSG_TELEMETRY_JSON, j.data(), static_cast<uint32_t>(j.size()));

    // 2) XT-16 点云（建图态降至 2Hz / 6000 点，体检态正常频率）
    if (ch_enabled("xt") && m_xt && now >= next_xt) {
      double xt_interval = (mode == 1) ? 0.50 : (g_wireless ? 0.25 : 0.18);
      size_t xt_max = (mode == 1) ? 6000 : (g_wireless ? 12000 : 32000);
      next_xt = now + xt_interval;
      decode_pointcloud2(*m_xt, xt_max, tmp_xyz);
      if (!tmp_xyz.empty()) {
        encode_cloud_quantized(tmp_xyz, 0, payload);
        send_frame(MSG_CLOUD_XT, payload);
      }
    }

    // 3) 原厂近场雷达（建图态自动暂停，省算力和无线带宽）
    if (ch_enabled("cloud") && mode == 0 && m_near) {
      size_t near_max = g_wireless ? 4800 : 12000;
      decode_pointcloud2(*m_near, near_max, tmp_xyz);
      if (!tmp_xyz.empty()) {
        encode_cloud_quantized(tmp_xyz, 0, payload);
        send_frame(MSG_CLOUD_NEAR, payload);
      }
    }

    // 4) 335L 双目 RGB / Depth 图传
    const int eff_video = (vmode != 0) ? vmode : ((mode == 1) ? 2 : 1);
    const bool want_color = ch_enabled("color") && static_cast<bool>(m_color);
    const bool want_depth = ch_enabled("depth") && static_cast<bool>(m_depth);
    if (eff_video != 3 && now >= next_video && (want_color || want_depth)) {
      const bool low_p = (eff_video == 2);
      next_video = now + (low_p ? 1.60 : (g_wireless ? 0.25 : 0.18));
      if (want_color && encode_image_jpeg(*m_color, low_p, payload)) {
        send_frame(MSG_IMAGE_COLOR, payload);
      }
      if (want_depth && encode_image_jpeg(*m_depth, low_p, payload)) {
        send_frame(MSG_IMAGE_DEPTH, payload);
      }
    }

    // 5) /cloud_registered 单帧配准 + 20cm 体素增量 delta
    if (ch_enabled("reg")) {
    if (!voxel_keys.empty() && (now - s_reg_mono > 6.0)) {
      voxel_keys.clear();
      voxel_xyz.clear();
      send_frame(MSG_MAP_RESET, nullptr, 0);
    }
    if (m_reg && now >= next_reg) {
      next_reg = now + 0.30;
      decode_pointcloud2(*m_reg, 8000, tmp_xyz);
      if (!tmp_xyz.empty()) {
        encode_cloud_quantized(tmp_xyz, 0, payload);
        send_frame(MSG_CLOUD_REG, payload);

        delta_xyz.clear();
        const size_t n = tmp_xyz.size() / 3;
        for (size_t i = 0; i < n; ++i) {
          float x = tmp_xyz[i * 3], y = tmp_xyz[i * 3 + 1], z = tmp_xyz[i * 3 + 2];
          if (std::fabs(x) > 80.0f || std::fabs(y) > 80.0f || z < -1.5f || z > 3.5f) continue;
          int32_t ix = static_cast<int32_t>(std::floor(x * VOXEL_INV));
          int32_t iy = static_cast<int32_t>(std::floor(y * VOXEL_INV));
          int32_t iz = static_cast<int32_t>(std::floor(z * VOXEL_INV));
          int64_t key = pack_voxel_key(ix, iy, iz);
          if (voxel_keys.size() < MAX_VOXEL_POINTS && voxel_keys.insert(key).second) {
            voxel_xyz.push_back(x);
            voxel_xyz.push_back(y);
            voxel_xyz.push_back(z);
            delta_xyz.push_back(x);
            delta_xyz.push_back(y);
            delta_xyz.push_back(z);
          }
        }
        if (!delta_xyz.empty() && (now - s_octo_mono > 5.0)) {
          encode_cloud_quantized(delta_xyz, 2, payload);
          send_frame(MSG_MAP_DELTA, payload);
        }
      }
    }
    }

    // 6) OctoMap Marker
    if (ch_enabled("octomap") && m_octo && !m_octo->points.empty()) {
      const size_t pn = m_octo->points.size();
      const size_t step = (pn > 45000) ? ((pn + 44999) / 45000) : 1;
      octo_xyz.clear();
      octo_xyz.reserve((pn / step + 1) * 3);
      for (size_t i = 0; i < pn; i += step) {
        const auto& p = m_octo->points[i];
        if (std::isfinite(p.x) && std::isfinite(p.y) && std::isfinite(p.z)) {
          octo_xyz.push_back(static_cast<float>(p.x));
          octo_xyz.push_back(static_cast<float>(p.y));
          octo_xyz.push_back(static_cast<float>(p.z));
        }
      }
      octo_dirty = !octo_xyz.empty();
    }

    // 按需或 OctoMap 更新推送全量快照
    if (ch_enabled("octomap") || ch_enabled("reg")) {
    if (g_want_snapshot.exchange(false)) {
      if (ch_enabled("octomap") && !octo_xyz.empty() && (now - s_octo_mono < 15.0)) {
        encode_cloud_quantized(octo_xyz, 1, payload);
        send_frame(MSG_MAP_SNAPSHOT, payload);
      } else if (ch_enabled("reg") && !voxel_xyz.empty()) {
        encode_cloud_quantized(voxel_xyz, 2, payload);
        send_frame(MSG_MAP_SNAPSHOT, payload);
      }
    } else if (ch_enabled("octomap") && octo_dirty && (now - last_octo_snap >= 1.2)) {
      encode_cloud_quantized(octo_xyz, 1, payload);
      send_frame(MSG_MAP_SNAPSHOT, payload);
      octo_dirty = false;
      last_octo_snap = now;
    }
    }

    // 7) 2D 占据栅格
    if (ch_enabled("map2d")) {
    if (m_proj) {
      int pw = static_cast<int>(m_proj->info.width);
      int ph = static_cast<int>(m_proj->info.height);
      if (pw > 0 && ph > 0 && static_cast<size_t>(pw) * ph <= 250000 &&
          m_proj->data.size() == static_cast<size_t>(pw) * ph) {
        has_proj_map = encode_map2d_binary(
            pw, ph, m_proj->info.resolution,
            static_cast<float>(m_proj->info.origin.position.x),
            static_cast<float>(m_proj->info.origin.position.y),
            0, reinterpret_cast<const uint8_t*>(m_proj->data.data()), m_proj->data.size(),
            map2d_proj_buf);
        proj_dirty = has_proj_map;
      }
    }
    if (now >= next_map2d) {
      next_map2d = now + 1.0;
      if (has_proj_map && (now - s_proj_mono < 15.0) && proj_dirty) {
        send_frame(MSG_MAP_2D, map2d_proj_buf);
        proj_dirty = false;
      } else if (!octo_xyz.empty() && (now - s_octo_mono < 15.0)) {
        if (project_points_to_map2d(octo_xyz, s_robot_z, 1, payload)) {
          send_frame(MSG_MAP_2D, payload);
        }
      } else if (!voxel_xyz.empty()) {
        if (project_points_to_map2d(voxel_xyz, s_robot_z, 2, payload)) {
          send_frame(MSG_MAP_2D, payload);
        }
      }
    }
    }
  }

  g_running.store(false);
  rclcpp::shutdown();
  if (spin_thread.joinable()) spin_thread.join();
  if (ctrl_thread.joinable()) ctrl_thread.detach();
  if (g_out_fd >= 0) ::close(g_out_fd);
  return 0;
}
