#!/usr/bin/env bash
set -euo pipefail

# Build an x86_64 Microsoft WSL2 Linux kernel (bzImage) with Android BinderFS enabled
# for Windows + Kiri Mode (Redroid). Runs on Linux/WSL2 directly or inside an x86_64
# Debian/Ubuntu Docker/Kiri container when invoked on macOS/Windows.

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
KERNEL_TAG="${WSL_KERNEL_TAG:-linux-msft-wsl-6.18.64.2}"
OUT_DIR="${OUT_DIR:-${ROOT_DIR}/dist/wsl-kernel}"

mkdir -p "${OUT_DIR}"

build_inside_linux() {
  local work_dir
  work_dir="$(mktemp -d)"
  trap 'rm -rf "${work_dir}"' RETURN

  export DEBIAN_FRONTEND=noninteractive
  apt-get update
  apt-get install -y --no-install-recommends \
    ca-certificates \
    build-essential \
    flex \
    bison \
    bc \
    dwarves \
    libssl-dev \
    libelf-dev \
    cpio \
    rsync \
    git \
    file

  git clone --depth 1 --branch "${KERNEL_TAG}" \
    https://github.com/microsoft/WSL2-Linux-Kernel.git "${work_dir}/src"

  cd "${work_dir}/src"
  cp arch/x86/configs/config-wsl .config
  ./scripts/config \
    --enable ANDROID_BINDER_IPC \
    --enable ANDROID_BINDERFS \
    --set-str ANDROID_BINDER_DEVICES "binder,hwbinder,vndbinder"
  make ARCH=x86_64 olddefconfig

  grep -q '^CONFIG_ANDROID_BINDER_IPC=y$' .config
  grep -q '^CONFIG_ANDROID_BINDERFS=y$' .config

  make -j"$(nproc)" ARCH=x86_64 bzImage

  cp arch/x86/boot/bzImage "${OUT_DIR}/bzImage"
  cp .config "${OUT_DIR}/config-wsl-binder"
  (cd "${OUT_DIR}" && sha256sum bzImage > bzImage.sha256)
  echo "Built ${OUT_DIR}/bzImage"
}

if [[ "${1:-}" == "--inside-container" ]]; then
  build_inside_linux
  exit 0
fi

if [[ "$(uname -s)" == "Linux" ]] && [[ "$(uname -m)" == "x86_64" ]] && command -v apt-get >/dev/null 2>&1; then
  if [[ "$(id -u)" -ne 0 ]]; then
    echo "Run with sudo on x86_64 Debian/Ubuntu, or use Docker/Kiri container mode."
    exit 1
  fi
  build_inside_linux
  exit 0
fi

RUNTIME="${CONTAINER_CLI:-}"
if [[ -z "${RUNTIME}" ]]; then
  if command -v docker >/dev/null 2>&1; then
    RUNTIME="docker"
  elif command -v kiri >/dev/null 2>&1; then
    RUNTIME="kiri"
  else
    echo "Neither docker nor kiri found. Run on GitHub Actions (.github/workflows/build-wsl-binder-kernel.yml) or install docker/kiri." >&2
    exit 1
  fi
fi

echo "Building WSL2 bzImage (${KERNEL_TAG}) inside linux/amd64 Ubuntu container via ${RUNTIME}..."
"${RUNTIME}" run --rm --platform linux/amd64 \
  -e "WSL_KERNEL_TAG=${KERNEL_TAG}" \
  -e "OUT_DIR=/out" \
  -v "${ROOT_DIR}/scripts:/scripts:ro" \
  -v "${OUT_DIR}:/out" \
  ubuntu:24.04 \
  bash /scripts/build-wsl-kernel.sh --inside-container
