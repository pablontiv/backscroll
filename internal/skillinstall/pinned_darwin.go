//go:build darwin

package skillinstall

import "golang.org/x/sys/unix"

const pinnedAncestorAccess = unix.O_RDONLY
