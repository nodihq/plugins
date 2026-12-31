package main

import (
	"runtime"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

var ole = windows.NewLazySystemDLL("ole32.dll")
var create = ole.NewProc("CoCreateInstance")
var clearProp = ole.NewProc("PropVariantClear")

func guid(s string) windows.GUID { g, _ := windows.GUIDFromString("{" + s + "}"); return g }

var (
	enumeratorClass = guid("BCDE0395-E52F-467C-8E3D-C4579291692E")
	enumeratorIID   = guid("A95664D2-9614-4F35-A746-DE8DB63617E6")
	clientIID       = guid("1CB9AD4C-DBFA-4C32-B178-C2F568A703B2")
	renderIID       = guid("F294ACFC-3146-4483-A7BF-ADDCA7C260E2")
	captureIID      = guid("C8ADBD64-E71E-48A0-A4DE-185C395CD317")
)

type com struct{ vt *[16]uintptr }

//go:uintptrescapes
func (c *com) call(index int, args ...uintptr) error {
	ret, _, _ := syscall.SyscallN(c.vt[index], append([]uintptr{uintptr(unsafe.Pointer(c))}, args...)...)
	switch uint32(ret) {
	case 0x80070005, 0x88890022:
		return denied
	case 0x8889000a, 0x8889000e:
		return occupied
	case 0x88890004, 0x8889000f:
		return noDevice
	}
	if int32(ret) < 0 {
		return audioFailed
	}
	return nil
}
func (c *com) release() { c.call(2) }
func withEnumerator(fn func(*com) error) error {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	if err := windows.CoInitializeEx(0, 0); err == nil || err == syscall.Errno(1) {
		defer windows.CoUninitialize()
	} else {
		return audioFailed
	}
	var e *com
	r, _, _ := create.Call(uintptr(unsafe.Pointer(&enumeratorClass)), 0, 23, uintptr(unsafe.Pointer(&enumeratorIID)), uintptr(unsafe.Pointer(&e)))
	if int32(r) < 0 {
		return noDevice
	}
	defer e.release()
	return fn(e)
}
func (c *com) id() string {
	var id *uint16
	if c.call(5, uintptr(unsafe.Pointer(&id))) != nil {
		return ""
	}
	defer windows.CoTaskMemFree(unsafe.Pointer(id))
	return windows.UTF16PtrToString(id)
}
func (c *com) name() string {
	var store *com
	if c.call(4, 0, uintptr(unsafe.Pointer(&store))) != nil {
		return c.id()
	}
	defer store.release()
	key := struct {
		fmt windows.GUID
		pid uint32
	}{guid("A45C254E-DF1C-4EFD-8020-67D146A850E0"), 14}
	var v struct {
		variant  uint16
		reserved [3]uint16
		str      *uint16
		extra    uintptr
	}
	if store.call(5, uintptr(unsafe.Pointer(&key)), uintptr(unsafe.Pointer(&v))) == nil {
		defer clearProp.Call(uintptr(unsafe.Pointer(&v)))
		if v.variant == 31 {
			return windows.UTF16PtrToString(v.str)
		}
	}
	return c.id()
}
func enumerate() (inventory, error) {
	inv := emptyInventory()
	err := withEnumerator(func(e *com) error {
		for flow := uintptr(0); flow < 2; flow++ {
			var def, list *com
			defaultID := ""
			if e.call(4, flow, 1, uintptr(unsafe.Pointer(&def))) == nil {
				defaultID = def.id()
				def.release()
			}
			if err := e.call(3, flow, 1, uintptr(unsafe.Pointer(&list))); err != nil {
				return err
			}
			defer list.release()
			var count uint32
			if err := list.call(3, uintptr(unsafe.Pointer(&count))); err != nil {
				return err
			}
			for i := uint32(0); i < count; i++ {
				var d *com
				if list.call(4, uintptr(i), uintptr(unsafe.Pointer(&d))) != nil {
					continue
				}
				id, name := d.id(), d.name()
				d.release()
				if id == "" {
					continue
				}
				if flow == 0 {
					inv.Outputs = append(inv.Outputs, endpoint{portID("out-", id), name, "", id == defaultID, id})
					inv.Inputs = append(inv.Inputs, endpoint{portID("loop-", id), name, "system", false, id})
				} else {
					inv.Inputs = append(inv.Inputs, endpoint{portID("mic-", id), name, "microphone", id == defaultID, id})
				}
			}
		}
		return nil
	})
	return inv, err
}

func openAudio(d endpoint, process deviceIO) (audioHandle, error) {
	ready := make(chan error, 1)
	failed := make(chan error, 1)
	done := make(chan struct{})
	stop := make(chan struct{})
	go func() {
		defer close(done)
		started := false
		err := withEnumerator(func(e *com) error {
			id, err := windows.UTF16PtrFromString(d.native)
			if err != nil {
				return noDevice
			}
			var device, client, service *com
			if err = e.call(5, uintptr(unsafe.Pointer(id)), uintptr(unsafe.Pointer(&device))); err != nil {
				return err
			}
			defer device.release()
			if err = device.call(3, uintptr(unsafe.Pointer(&clientIID)), 23, 0, uintptr(unsafe.Pointer(&client))); err != nil {
				return err
			}
			defer client.release()
			// Shared mode uses the system converter to adapt PCM to the mix format.
			format := [9]uint16{1, 2, 48000, 0, 192000 % 65536, 192000 / 65536, 4, 16, 0}
			flags := uintptr(0x88000000)
			if d.Kind == "system" {
				flags |= 0x20000
			}
			if err = client.call(3, 0, flags, 600000, 0, uintptr(unsafe.Pointer(&format)), 0); err != nil {
				return err
			}
			var frames uint32
			if err = client.call(4, uintptr(unsafe.Pointer(&frames))); err != nil {
				return err
			}
			iid := &renderIID
			if d.Kind != "" {
				iid = &captureIID
			}
			if err = client.call(14, uintptr(unsafe.Pointer(iid)), uintptr(unsafe.Pointer(&service))); err != nil {
				return err
			}
			defer service.release()
			if err = client.call(10); err != nil {
				return err
			}
			defer client.call(11)
			started = true
			ready <- nil
			tick := time.NewTicker(5 * time.Millisecond)
			defer tick.Stop()
			start := time.Now()
			var written int64
			for {
				select {
				case <-stop:
					return nil
				case <-tick.C:
				}
				if d.Kind == "" {
					var used uint32
					if err = client.call(6, uintptr(unsafe.Pointer(&used))); err != nil {
						return err
					}
					if used >= frames {
						continue
					}
					var ptr *int16
					n := uintptr(frames - used)
					if err = service.call(3, n, uintptr(unsafe.Pointer(&ptr))); err != nil {
						return err
					}
					process(unsafe.Slice(ptr, 2*n))
					if err = service.call(4, n, 0); err != nil {
						return err
					}
					continue
				}
				for {
					var n, flags uint32
					var ptr *int16
					if err = service.call(5, uintptr(unsafe.Pointer(&n))); err != nil {
						return err
					}
					if n == 0 {
						break
					}
					if err = service.call(3, uintptr(unsafe.Pointer(&ptr)), uintptr(unsafe.Pointer(&n)), uintptr(unsafe.Pointer(&flags)), 0, 0); err != nil {
						return err
					}
					if flags&2 != 0 || ptr == nil {
						process(make([]int16, n*2))
					} else {
						process(unsafe.Slice(ptr, n*2))
					}
					written += int64(n)
					if err = service.call(4, uintptr(n)); err != nil {
						return err
					}
				}
				// A silent endpoint stops producing loopback packets. Keep a small
				// allowance for packets still in the engine, then advance with silence.
				if d.Kind == "system" {
					due := time.Since(start).Microseconds()*48/1000 - written
					if due > 1920 {
						n := min(due-960, 4800)
						process(make([]int16, n*2))
						written += n
					}
				}
			}
		})
		if !started {
			ready <- err
		} else if err != nil {
			failed <- err
		}
	}()
	if err := <-ready; err != nil {
		return audioHandle{}, err
	}
	return audioHandle{func() { close(stop); <-done }, failed}, nil
}
