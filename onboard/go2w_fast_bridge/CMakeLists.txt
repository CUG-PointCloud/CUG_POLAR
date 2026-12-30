cmake_minimum_required(VERSION 3.10)
project(go2w_fast_bridge)

if(NOT CMAKE_CXX_STANDARD)
  set(CMAKE_CXX_STANDARD 17)
endif()
set(CMAKE_CXX_STANDARD_REQUIRED ON)

if(CMAKE_COMPILER_IS_GNUCXX OR CMAKE_CXX_COMPILER_ID MATCHES "Clang")
  add_compile_options(-O3 -Wall -Wextra -Wpedantic)
endif()

find_package(ament_cmake REQUIRED)
find_package(rclcpp REQUIRED)
find_package(sensor_msgs REQUIRED)
find_package(std_msgs REQUIRED)
find_package(nav_msgs REQUIRED)
find_package(geometry_msgs REQUIRED)
find_package(visualization_msgs REQUIRED)
find_package(unitree_go REQUIRED)
find_package(OpenCV REQUIRED COMPONENTS core imgproc imgcodecs)
find_package(ZLIB REQUIRED)
find_package(Threads REQUIRED)

add_executable(go2w_fast_bridge src/main.cpp)

ament_target_dependencies(go2w_fast_bridge
  rclcpp
  sensor_msgs
  std_msgs
  nav_msgs
  geometry_msgs
  visualization_msgs
  unitree_go
)

target_include_directories(go2w_fast_bridge PRIVATE ${OpenCV_INCLUDE_DIRS})
target_link_libraries(go2w_fast_bridge
  ${OpenCV_LIBS}
  ZLIB::ZLIB
  Threads::Threads
)

install(TARGETS go2w_fast_bridge
  DESTINATION lib/${PROJECT_NAME}
)

ament_package()
