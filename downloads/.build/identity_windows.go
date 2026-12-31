package main

import (
	"fmt"
	"os"
	"syscall"
)

func identity(f *os.File) (string, error) {
	var s syscall.ByHandleFileInformation
	if err := syscall.GetFileInformationByHandle(syscall.Handle(f.Fd()), &s); err != nil {
		return "", err
	}
	if s.NumberOfLinks != 1 {
		return "", changed
	}
	return fmt.Sprintf("%d:%d:%d:%d", s.VolumeSerialNumber, s.FileIndexHigh, s.FileIndexLow, s.CreationTime.Nanoseconds()), nil
}
