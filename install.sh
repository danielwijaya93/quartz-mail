#!/bin/sh
# Install or upgrade the standalone quartz-mail binary from GitHub Releases.
# Verifies SHA-256 against SHA256SUMS.txt before installing.
#
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/danielwijaya93/quartz-mail/main/install.sh | sudo sh
#   # Or install to ~/.local/bin without sudo:
#   curl -fsSL https://raw.githubusercontent.com/danielwijaya93/quartz-mail/main/install.sh | sh
#   # Pin a specific release tag:
#   curl -fsSL https://raw.githubusercontent.com/danielwijaya93/quartz-mail/main/install.sh | VERSION=v1.0.0 sudo -E sh
set -eu

REPO="danielwijaya93/quartz-mail"
VERSION="${VERSION:-latest}"

OS="$(uname -s | tr '[:upper:]' '[:lower:]')"
ARCH="$(uname -m)"
case "${OS}/${ARCH}" in
  linux/x86_64|linux/amd64)   ARTIFACT="quartz-mail-linux-x64" ;;
  linux/aarch64|linux/arm64)  ARTIFACT="quartz-mail-linux-arm64" ;;
  darwin/arm64|darwin/aarch64) ARTIFACT="quartz-mail-darwin-arm64" ;;
  *)
    echo "ERROR: unsupported platform ${OS}/${ARCH}" >&2
    exit 1
    ;;
esac

if [ "$(id -u)" -eq 0 ]; then
  INSTALL_DIR="${INSTALL_DIR:-/usr/local/bin}"
else
  INSTALL_DIR="${INSTALL_DIR:-$HOME/.local/bin}"
fi

if [ "$VERSION" = "latest" ]; then
  BASE_URL="https://github.com/${REPO}/releases/latest/download"
else
  BASE_URL="https://github.com/${REPO}/releases/download/${VERSION}"
fi

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

echo "==> Downloading ${ARTIFACT} (${VERSION})..."
curl --proto '=https' --tlsv1.2 -fsSL "${BASE_URL}/${ARTIFACT}" -o "${TMP_DIR}/${ARTIFACT}"
curl --proto '=https' --tlsv1.2 -fsSL "${BASE_URL}/SHA256SUMS.txt" -o "${TMP_DIR}/SHA256SUMS.txt"

EXPECTED="$(grep " ${ARTIFACT}\$" "${TMP_DIR}/SHA256SUMS.txt" | head -n 1 | awk '{print $1}')"
if [ -z "$EXPECTED" ]; then
  echo "ERROR: ${ARTIFACT} not found in SHA256SUMS.txt" >&2
  exit 1
fi

if command -v sha256sum >/dev/null 2>&1; then
  ACTUAL="$(sha256sum "${TMP_DIR}/${ARTIFACT}" | awk '{print $1}')"
elif command -v shasum >/dev/null 2>&1; then
  ACTUAL="$(shasum -a 256 "${TMP_DIR}/${ARTIFACT}" | awk '{print $1}')"
else
  echo "ERROR: neither sha256sum nor shasum found" >&2
  exit 1
fi

if [ "$ACTUAL" != "$EXPECTED" ]; then
  echo "ERROR: SHA-256 mismatch for ${ARTIFACT} (expected ${EXPECTED}, got ${ACTUAL})" >&2
  exit 1
fi
echo "==> Checksum verified (${ACTUAL})"

mkdir -p "${INSTALL_DIR}"
install -m 0755 "${TMP_DIR}/${ARTIFACT}" "${INSTALL_DIR}/quartz-mail"
echo "==> Installed $("${INSTALL_DIR}/quartz-mail" --version 2>/dev/null || echo quartz-mail) to ${INSTALL_DIR}/quartz-mail"

# Restart systemd service if already active (system service when root, user service otherwise)
if command -v systemctl >/dev/null 2>&1; then
  if [ "$(id -u)" -eq 0 ]; then
    if systemctl is-active --quiet quartz-mail.service 2>/dev/null; then
      systemctl restart quartz-mail.service
      echo "==> Restarted system quartz-mail.service"
    else
      echo "==> Note: if you run quartz-mail as a systemd user unit, restart it as your user:"
      echo "    systemctl --user restart quartz-mail.service"
    fi
  elif systemctl --user is-active --quiet quartz-mail.service 2>/dev/null; then
    systemctl --user restart quartz-mail.service
    echo "==> Restarted user quartz-mail.service"
  fi
fi
