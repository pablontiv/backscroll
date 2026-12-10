//go:build linux

package skillinstall

import "golang.org/x/sys/unix"

// Ancestors need not be readable in a subtree sandbox. O_PATH still requires
// search permission when opening the next component relative to the descriptor.
const pinnedAncestorAccess = unix.O_PATH
