package main

import (
	"errors"
	"os"
	"strings"
	"time"

	"github.com/jfreymuth/pulse"
	"github.com/jfreymuth/pulse/proto"
)

func pulseError(err error) error {
	switch err {
	case proto.ErrAccessDenied:
		return denied
	case proto.ErrDeviceOrResourceBusy:
		return occupied
	case proto.ErrNoSuchEntity:
		return noDevice
	}
	if errors.Is(err, os.ErrPermission) {
		return denied
	}
	return audioFailed
}
func client() (*pulse.Client, error) {
	return pulse.NewClient(pulse.ClientApplicationName("Recorder"), pulse.ClientTimeout(3*time.Second))
}
func enumerate() (inventory, error) {
	inv := emptyInventory()
	c, err := client()
	if err != nil {
		if errors.Is(err, os.ErrPermission) || err == proto.ErrAccessDenied {
			return inv, denied
		}
		return inv, nil
	}
	defer c.Close()
	var server proto.GetServerInfoReply
	if err = c.RawRequest(&proto.GetServerInfo{}, &server); err != nil {
		return inv, pulseError(err)
	}
	var sources proto.GetSourceInfoListReply
	if err = c.RawRequest(&proto.GetSourceInfoList{}, &sources); err != nil {
		return inv, pulseError(err)
	}
	for _, s := range sources {
		kind := "microphone"
		if s.MonitorSourceIndex != proto.Undefined || strings.HasSuffix(s.SourceName, ".monitor") {
			kind = "system"
		}
		inv.Inputs = append(inv.Inputs, endpoint{portID("in-", s.SourceName), strings.TrimPrefix(s.Device, "Monitor of "), kind, kind == "microphone" && server.DefaultSourceName == s.SourceName, s.SourceName})
	}
	outputs, err := c.ListSinks()
	if err != nil {
		return inv, pulseError(err)
	}
	for _, s := range outputs {
		inv.Outputs = append(inv.Outputs, endpoint{portID("out-", s.ID()), s.Name(), "", server.DefaultSinkName == s.ID(), s.ID()})
	}
	return inv, nil
}
func openAudio(d endpoint, process deviceIO) (audioHandle, error) {
	c, err := client()
	if err != nil {
		return audioHandle{}, pulseError(err)
	}
	failure := make(chan error, 1)
	stop := make(chan struct{})
	h := audioHandle{close: func() { close(stop); c.Close() }, failed: failure}
	if d.Kind != "" {
		src, err := c.SourceByID(d.native)
		if err != nil {
			c.Close()
			return audioHandle{}, missingInput
		}
		stream, err := c.NewRecord(pulse.Int16Writer(func(p []int16) (int, error) { process(p); return len(p), nil }),
			pulse.RecordSource(src), pulse.RecordStereo, pulse.RecordSampleRate(48000), pulse.RecordLatency(.02))
		if err != nil {
			c.Close()
			return audioHandle{}, pulseError(err)
		}
		stream.Start()
	} else {
		sink, err := c.SinkByID(d.native)
		if err != nil {
			c.Close()
			return audioHandle{}, missingOutput
		}
		stream, err := c.NewPlayback(pulse.Int16Reader(func(p []int16) (int, error) { process(p); return len(p), nil }),
			pulse.PlaybackSink(sink), pulse.PlaybackStereo, pulse.PlaybackSampleRate(48000), pulse.PlaybackLatency(.06))
		if err != nil {
			c.Close()
			return audioHandle{}, pulseError(err)
		}
		stream.Start()
	}
	go func() {
		tick := time.NewTicker(2 * time.Second)
		defer tick.Stop()
		for {
			select {
			case <-stop:
				return
			case <-tick.C:
				var reply proto.GetServerInfoReply
				if c.RawRequest(&proto.GetServerInfo{}, &reply) != nil {
					failure <- errors.New("The audio server disconnected.")
					return
				}
			}
		}
	}()
	return h, nil
}
