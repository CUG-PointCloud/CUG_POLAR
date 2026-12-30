from setuptools import setup

setup(
    name='go2w_survey',
    version='0.1.0',
    packages=['go2w_survey'],
    data_files=[
        ('share/ament_index/resource_index/packages', ['resource/go2w_survey']),
        ('share/go2w_survey', ['package.xml', 'profile.json']),
    ],
    install_requires=['setuptools'],
    zip_safe=True,
    maintainer='Go2-W',
    maintainer_email='maintainer@example.invalid',
    description='Onboard data capture and supervised FAST-LIO for Go2-W',
    license='Proprietary',
    entry_points={'console_scripts': [
        'survey_manager_node = go2w_survey.node:main',
        'survey_bridge = go2w_survey.bridge:main',
        'rebuild_survey = go2w_survey.rebuild:main',
    ]},
)
