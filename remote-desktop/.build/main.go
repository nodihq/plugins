package main

import (
	"io"
	"log"
	"os"

	"github.com/nodihq/sdk"
)

func main() {
	log.SetOutput(io.Discard)
	if sink, err := os.OpenFile(os.DevNull, os.O_WRONLY, 0); err == nil {
		os.Stderr = sink
	}
	if err := nodi.OnOpen("connect", handleConnect); err != nil {
		return
	}
	if err := nodi.On("rdp-probe", handleRDPProbe); err != nil {
		return
	}
	if err := nodi.OnOpen("rdp-connect", handleRDPConnect); err != nil {
		return
	}
	_ = nodi.Main()
}
