#!/usr/bin/env bash
set -euo pipefail

IMAGE_NAME="st-android-build:local"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/../.." && pwd)"

cd "${ROOT_DIR}"

docker build -f ci/docker/Dockerfile -t "${IMAGE_NAME}" .

DOCKER_ENV_ARGS=()
if [ -n "${VERSION_NAME:-}" ]; then
  DOCKER_ENV_ARGS+=(-e "VERSION_NAME=${VERSION_NAME}")
fi
if [ -n "${VERSION_CODE:-}" ]; then
  DOCKER_ENV_ARGS+=(-e "VERSION_CODE=${VERSION_CODE}")
fi
if [ -n "${RELEASE_KEYSTORE_B64:-}" ]; then
  DOCKER_ENV_ARGS+=(-e "RELEASE_KEYSTORE_B64=${RELEASE_KEYSTORE_B64}")
fi
if [ -n "${RELEASE_STORE_PASSWORD:-}" ]; then
  DOCKER_ENV_ARGS+=(-e "RELEASE_STORE_PASSWORD=${RELEASE_STORE_PASSWORD}")
fi
if [ -n "${RELEASE_KEY_ALIAS:-}" ]; then
  DOCKER_ENV_ARGS+=(-e "RELEASE_KEY_ALIAS=${RELEASE_KEY_ALIAS}")
fi
if [ -n "${RELEASE_KEY_PASSWORD:-}" ]; then
  DOCKER_ENV_ARGS+=(-e "RELEASE_KEY_PASSWORD=${RELEASE_KEY_PASSWORD}")
fi
if [ -n "${GITHUB_REF_TYPE:-}" ]; then
  DOCKER_ENV_ARGS+=(-e "GITHUB_REF_TYPE=${GITHUB_REF_TYPE}")
fi
if [ -n "${GITHUB_REF_NAME:-}" ]; then
  DOCKER_ENV_ARGS+=(-e "GITHUB_REF_NAME=${GITHUB_REF_NAME}")
fi
if [ -n "${GITHUB_REF:-}" ]; then
  DOCKER_ENV_ARGS+=(-e "GITHUB_REF=${GITHUB_REF}")
fi
if [ -n "${GITHUB_RUN_NUMBER:-}" ]; then
  DOCKER_ENV_ARGS+=(-e "GITHUB_RUN_NUMBER=${GITHUB_RUN_NUMBER}")
fi
# Set by CI when out/android/arm64/node was restored from cache.
if [ -n "${SKIP_NODE_BUILD:-}" ]; then
  DOCKER_ENV_ARGS+=(-e "SKIP_NODE_BUILD=${SKIP_NODE_BUILD}")
fi
if [ -n "${ST_BRANCH:-}" ]; then
  DOCKER_ENV_ARGS+=(-e "ST_BRANCH=${ST_BRANCH}")
fi
if [ -n "${SKIP_WEB_BUILD:-}" ]; then
  DOCKER_ENV_ARGS+=(-e "SKIP_WEB_BUILD=${SKIP_WEB_BUILD}")
fi
BUILD_MODE="${BUILD_MODE:-release}"
DOCKER_ENV_ARGS+=(-e "BUILD_MODE=${BUILD_MODE}")

docker run --rm \
  -u "$(id -u):$(id -g)" \
  -v "${ROOT_DIR}:/workspace" \
  -w /workspace \
  "${DOCKER_ENV_ARGS[@]}" \
  "${IMAGE_NAME}" \
  bash -lc '\
    set -euo pipefail; \
    trap "rm -f /workspace/ci/keystore/release.jks" EXIT; \
    export HOME="/workspace/.home"; \
    export NPM_CONFIG_CACHE="${NPM_CONFIG_CACHE:-/tmp/.npm}"; \
    export GRADLE_USER_HOME="${GRADLE_USER_HOME:-/workspace/.gradle}"; \
    export ANDROID_USER_HOME="/workspace/.android"; \
    unset ANDROID_SDK_HOME ANDROID_PREFS_ROOT; \
    mkdir -p "$HOME" "$NPM_CONFIG_CACHE" "$GRADLE_USER_HOME" "$ANDROID_USER_HOME"; \
    touch "$ANDROID_USER_HOME/repositories.cfg" 2>/dev/null || true; \
    BUILD_MODE="${BUILD_MODE:-release}"; \
    if [ "$BUILD_MODE" = "release" ]; then \
      if [ -z "${RELEASE_KEYSTORE_B64:-}" ] || [ -z "${RELEASE_STORE_PASSWORD:-}" ] || [ -z "${RELEASE_KEY_ALIAS:-}" ]; then \
        echo "Release build requires RELEASE_KEYSTORE_B64, RELEASE_STORE_PASSWORD, and RELEASE_KEY_ALIAS" >&2; \
        exit 1; \
      fi; \
      mkdir -p ci/keystore; \
      echo "$RELEASE_KEYSTORE_B64" | base64 -d > ci/keystore/release.jks; \
      chmod 600 ci/keystore/release.jks; \
      export RELEASE_STORE_FILE="/workspace/ci/keystore/release.jks"; \
      if [ -z "${RELEASE_KEY_PASSWORD:-}" ]; then \
        export RELEASE_KEY_PASSWORD="$RELEASE_STORE_PASSWORD"; \
      fi; \
    fi; \
    NDK_ROOT="${ANDROID_NDK_HOME:-}"; \
    if [ -z "$NDK_ROOT" ]; then \
      NDK_ROOT="$(ls -d /opt/android-sdk/ndk/* 2>/dev/null | head -n1 || true)"; \
    fi; \
    if [ -z "$NDK_ROOT" ]; then \
      NDK_ROOT="$(ls -d /opt/android-sdk-linux/ndk/* 2>/dev/null | head -n1 || true)"; \
    fi; \
    if [ -z "$NDK_ROOT" ] || [ ! -d "$NDK_ROOT" ]; then \
      echo "Android NDK not found in container"; \
      exit 1; \
    fi; \
    TOOLCHAIN="$NDK_ROOT/toolchains/llvm/prebuilt/linux-x86_64"; \
    if [ ! -d "$TOOLCHAIN" ]; then \
      echo "NDK toolchain not found at $TOOLCHAIN"; \
      exit 1; \
    fi; \
    export ANDROID_NDK_HOME="$NDK_ROOT"; \
    export ANDROID_API=26; \
    ABI_TRIPLE="aarch64-linux-android"; \
    SYSROOT_LIB="$NDK_ROOT/toolchains/llvm/prebuilt/linux-x86_64/sysroot/usr/lib"; \
    LIBCXX_PATH="$SYSROOT_LIB/$ABI_TRIPLE/$ANDROID_API/libc++_shared.so"; \
    if [ ! -f "$LIBCXX_PATH" ]; then \
      LIBCXX_PATH="$SYSROOT_LIB/$ABI_TRIPLE/libc++_shared.so"; \
    fi; \
    if [ ! -f "$LIBCXX_PATH" ]; then \
      echo "Expected libc++_shared.so not found for $ABI_TRIPLE (API $ANDROID_API) under $SYSROOT_LIB"; \
      find "$SYSROOT_LIB" -path "*/libc++_shared.so" -print || true; \
      exit 1; \
    fi; \
    python3 ci/scripts/check_elf_align.py "$TOOLCHAIN/bin/llvm-readelf" "$LIBCXX_PATH"; \
    if [ "${SKIP_NODE_BUILD:-}" = "1" ] && [ -f out/android/arm64/node ]; then \
      echo "Using cached Node.js binary: out/android/arm64/node"; \
    else \
      ./tools/node/scripts/build_node_android.sh arm64; \
    fi; \
    mkdir -p app/src/main/jniLibs/arm64-v8a; \
    cp out/android/arm64/node app/src/main/jniLibs/arm64-v8a/libnode.so; \
    cp "$LIBCXX_PATH" app/src/main/jniLibs/arm64-v8a/libc++_shared.so; \
    python3 ci/scripts/check_elf_align.py "$TOOLCHAIN/bin/llvm-readelf" \
      app/src/main/jniLibs/arm64-v8a/libnode.so \
      app/src/main/jniLibs/arm64-v8a/libc++_shared.so; \
    bash ci/scripts/build_st_bundle.sh; \
    if [ "$BUILD_MODE" = "release" ]; then \
      rm -f app/build/outputs/apk/release/*.apk; \
      gradle :app:assembleRelease --stacktrace --no-daemon; \
    else \
      rm -f app/build/outputs/apk/debug/*.apk; \
      gradle :app:assembleDebug --stacktrace --no-daemon; \
    fi; \
  '

APK_PATH=""
IS_RELEASE_APK=0
if [ "${BUILD_MODE}" = "release" ]; then
  if [ -f "${ROOT_DIR}/app/build/outputs/apk/release/app-release.apk" ]; then
    APK_PATH="${ROOT_DIR}/app/build/outputs/apk/release/app-release.apk"
    IS_RELEASE_APK=1
  fi
elif [ -f "${ROOT_DIR}/app/build/outputs/apk/debug/app-debug.apk" ]; then
  APK_PATH="${ROOT_DIR}/app/build/outputs/apk/debug/app-debug.apk"
fi

if [ -n "${APK_PATH}" ]; then
  VERSION_LABEL="${VERSION_NAME:-}"
  if [ -z "${VERSION_LABEL}" ] && [ -n "${GITHUB_REF_NAME:-}" ]; then
    VERSION_LABEL="${GITHUB_REF_NAME#refs/tags/}"
  fi
  VERSION_LABEL="${VERSION_LABEL#v}"
  if [ -z "${VERSION_LABEL}" ]; then
    VERSION_LABEL="${ST_BRANCH:-next}"
  fi
  SAFE_LABEL="$(printf '%s' "${VERSION_LABEL}" | tr '/ ' '--')"
  mkdir -p "${ROOT_DIR}/out"
  rm -f "${ROOT_DIR}"/out/*.apk
  if [ "${IS_RELEASE_APK}" = "1" ]; then
    OUT_APK_NAME="st-next-${SAFE_LABEL}.apk"
  else
    OUT_APK_NAME="st-next-${SAFE_LABEL}-debug.apk"
  fi
  cp -f "${APK_PATH}" "${ROOT_DIR}/out/${OUT_APK_NAME}"
  printf '\nAPK: %s\n' "${ROOT_DIR}/out/${OUT_APK_NAME}"
else
  printf '\nAPK not found for BUILD_MODE=%s\n' "${BUILD_MODE}" >&2
  exit 1
fi
