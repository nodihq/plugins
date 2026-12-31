package main

import (
	"bufio"
	"os"
	"strings"
	"syscall"
)

// A bind mount can lead back into the scan even when st_dev is unchanged.
func mounts() map[string]bool {
	result := make(map[string]bool)
	f, err := os.Open("/proc/self/mountinfo")
	if err != nil {
		return result
	}
	defer f.Close()
	unescape := strings.NewReplacer(`\040`, " ", `\011`, "\t", `\012`, "\n", `\134`, `\`)
	lines := bufio.NewScanner(f)
	for lines.Scan() {
		parts := strings.Fields(lines.Text())
		if len(parts) >= 5 {
			result[unescape.Replace(parts[4])] = true
		}
	}
	return result
}

func virtual(path string) bool {
	var stat syscall.Statfs_t
	if syscall.Statfs(path, &stat) != nil {
		return false
	}
	switch stat.Type {
	case 0x9fa0, 0x62656572, 0x1cd1, 0x27e0eb, 0x63677270, 0x64626720:
		// proc, sysfs, devpts, cgroup, cgroup2 and debugfs
		return true
	}
	return false
}
