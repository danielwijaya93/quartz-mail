//go:build linux

package server

import (
	"fmt"
	"net"
	"syscall"
)

const statusSocketHasPeerAuth = true

func checkPeerUID(conn net.Conn, allowedUID int) error {
	if allowedUID < 0 {
		return nil
	}
	unixConn, ok := conn.(*net.UnixConn)
	if !ok {
		return fmt.Errorf("expected unix socket connection")
	}
	raw, err := unixConn.SyscallConn()
	if err != nil {
		return fmt.Errorf("syscall conn: %w", err)
	}
	var cred *syscall.Ucred
	var credErr error
	if err := raw.Control(func(fd uintptr) {
		cred, credErr = syscall.GetsockoptUcred(int(fd), syscall.SOL_SOCKET, syscall.SO_PEERCRED)
	}); err != nil {
		return fmt.Errorf("control fd: %w", err)
	}
	if credErr != nil {
		return fmt.Errorf("getsockopt SO_PEERCRED: %w", credErr)
	}
	if int(cred.Uid) != allowedUID && cred.Uid != 0 {
		return fmt.Errorf("peer uid %d not allowed (expected %d)", cred.Uid, allowedUID)
	}
	return nil
}
