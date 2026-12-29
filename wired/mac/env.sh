source /opt/ros/foxy/setup.bash
source /home/unitree/unitree_ws/install/setup.bash
export ROS_DOMAIN_ID=0 RMW_IMPLEMENTATION=rmw_cyclonedds_cpp CYCLONEDDS_URI=file:///home/unitree/cyclonedds_ws/cyclonedds.xml
export LD_LIBRARY_PATH=/home/unitree/cyclonedds_ws/install/cyclonedds/lib:${LD_LIBRARY_PATH:-}
