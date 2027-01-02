//go:build !linux

package server

import (
	"net"
	"runtime"
)

const statusSocketHasPeerAuth = false

func checkPeerUID(_ net.Conn, allowedUID int) error {
	return checkPeerUIDUnsupported(runtime.GOOS, allowedUID)
}
