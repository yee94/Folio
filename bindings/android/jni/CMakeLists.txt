cmake_minimum_required(VERSION 3.22.1)
project(folio_jni C)

set(FOLIO_CORE_HEADER_DIR "${CMAKE_CURRENT_SOURCE_DIR}/../../../core" CACHE PATH "Path to core/folio.h")
set(FOLIO_PREBUILT_DIR "${CMAKE_CURRENT_SOURCE_DIR}/../../../build/bindings/android/jniLibs/${ANDROID_ABI}" CACHE PATH "Path to prebuilt libfolio.so")

add_library(folio SHARED IMPORTED)
set_target_properties(folio PROPERTIES
    IMPORTED_LOCATION "${FOLIO_PREBUILT_DIR}/libfolio.so"
)

add_library(folio_jni SHARED
    folio_jni.c
)

target_include_directories(folio_jni PRIVATE "${FOLIO_CORE_HEADER_DIR}")
target_compile_options(folio_jni PRIVATE -Wall -Wextra -O2)
target_link_libraries(folio_jni PRIVATE folio)
