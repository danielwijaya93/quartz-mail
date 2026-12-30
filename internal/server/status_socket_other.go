//go:build !linux

package server

import "net"

func checkPeerUID(_ net.Conn, _ int) error {
	return nil
}
