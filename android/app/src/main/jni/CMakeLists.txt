# PocketPal application CMake.
#
# Why this file exists at all: dropping `externalNativeBuild.cmake.path`
# in build.gradle disables the React Native plugin's auto-injection of
# its default-app-setup CMakeLists, so we own the `appmodules` library
# from here on. The `include(...)` below is what keeps autolinking,
# TurboModule registration, and prefab linkage to libreactnative.so
# working — i.e. it's what makes the app boot.
#
# Why our extra source lives in a subdirectory: RN's template at
# default-app-setup/ReactNative-application.cmake does
# `file(GLOB *.cpp)` non-recursively in this directory, treating the
# presence of any *.cpp here as "user owns OnLoad.cpp too." Keeping
# `hardware_info.cpp` under src/ leaves that glob empty so the upstream
# default-app-setup/OnLoad.cpp (PlatformConstants + autolinked
# TurboModules + Fabric registry) keeps being picked up. We then add
# our source explicitly via `target_sources` after the include.
# Net effect: no vendored Meta code, nothing to resync on RN bumps.

cmake_minimum_required(VERSION 3.13)

# Library name expected by RN; do not rename — SoLoader maps it at startup.
project(appmodules)

include(${REACT_ANDROID_DIR}/cmake-utils/ReactNative-application.cmake)

target_sources(${CMAKE_PROJECT_NAME} PRIVATE src/hardware_info.cpp)

# TinyASR native engine (optional). The JNI shim is ALWAYS compiled; it reports
# the engine unavailable unless TINYASR_ENABLED, which we define only when a
# prebuilt libtinyasr.a for the ABI being built is present (populated by
# scripts/fetch-tinyasr-prebuilt.js into prebuilt/, gitignored). A fresh clone
# therefore builds cleanly and whisper keeps working — the gate is the .a, not
# the source. ANDROID_ABI is set per-ABI by Gradle's externalNativeBuild.
target_sources(${CMAKE_PROJECT_NAME} PRIVATE src/tinyasr/tinyasr_jni.cpp)
set(TINYASR_PREBUILT_DIR ${CMAKE_CURRENT_SOURCE_DIR}/prebuilt)
if(DEFINED ANDROID_ABI AND EXISTS ${TINYASR_PREBUILT_DIR}/${ANDROID_ABI}/libtinyasr.a)
  target_include_directories(${CMAKE_PROJECT_NAME} PRIVATE ${TINYASR_PREBUILT_DIR}/include)
  target_link_libraries(${CMAKE_PROJECT_NAME} ${TINYASR_PREBUILT_DIR}/${ANDROID_ABI}/libtinyasr.a)
  target_compile_definitions(${CMAKE_PROJECT_NAME} PRIVATE TINYASR_ENABLED=1)
  message(STATUS "TinyASR: linking prebuilt libtinyasr.a for ${ANDROID_ABI}")
else()
  message(STATUS "TinyASR: no prebuilt libtinyasr.a for ${ANDROID_ABI}; engine reports unavailable")
endif()

find_library(log-lib log)
target_link_libraries(${CMAKE_PROJECT_NAME} ${log-lib})
