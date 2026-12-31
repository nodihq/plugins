package main

import (
	"sync"
	"unsafe"

	"github.com/ebitengine/purego"
	"github.com/ebitengine/purego/objc"
)

type address struct{ selector, scope, element uint32 }
type asbd struct {
	rate                                                                           float64
	format, flags, packetBytes, packetFrames, frameBytes, channels, bits, reserved uint32
}
type queueBuffer struct {
	capacity uint32
	data     *int16
	size     uint32
}
type queueState struct {
	process deviceIO
	failed  chan error
}

var queues sync.Map
var (
	getSize                       func(uint32, *address, uint32, uintptr, *uint32) int32
	getData                       func(uint32, *address, uint32, uintptr, *uint32, unsafe.Pointer) int32
	cfText                        func(uintptr, *byte, int64, uint32) bool
	cfCreate                      func(uintptr, string, uint32) uintptr
	cfRelease                     func(uintptr)
	newInputQueue, newOutputQueue func(*asbd, uintptr, uintptr, uintptr, uintptr, uint32, *uintptr) int32
	setProperty                   func(uintptr, uint32, unsafe.Pointer, uint32) int32
	allocate                      func(uintptr, uint32, **queueBuffer) int32
	enqueue                       func(uintptr, *queueBuffer, uint32, uintptr) int32
	startQueue                    func(uintptr, uintptr) int32
	dispose                       func(uintptr, bool) int32
	inputCallback, outputCallback uintptr
	loadAudio                     = sync.OnceValue(func() bool {
		ca, e := purego.Dlopen("/System/Library/Frameworks/CoreAudio.framework/CoreAudio", purego.RTLD_NOW)
		if e != nil {
			return false
		}
		at, e := purego.Dlopen("/System/Library/Frameworks/AudioToolbox.framework/AudioToolbox", purego.RTLD_NOW)
		if e != nil {
			return false
		}
		cf, e := purego.Dlopen("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation", purego.RTLD_NOW)
		if e != nil {
			return false
		}
		purego.RegisterLibFunc(&getSize, ca, "AudioObjectGetPropertyDataSize")
		purego.RegisterLibFunc(&getData, ca, "AudioObjectGetPropertyData")
		purego.RegisterLibFunc(&cfText, cf, "CFStringGetCString")
		purego.RegisterLibFunc(&cfCreate, cf, "CFStringCreateWithCString")
		purego.RegisterLibFunc(&cfRelease, cf, "CFRelease")
		purego.RegisterLibFunc(&newInputQueue, at, "AudioQueueNewInput")
		purego.RegisterLibFunc(&newOutputQueue, at, "AudioQueueNewOutput")
		purego.RegisterLibFunc(&setProperty, at, "AudioQueueSetProperty")
		purego.RegisterLibFunc(&allocate, at, "AudioQueueAllocateBuffer")
		purego.RegisterLibFunc(&enqueue, at, "AudioQueueEnqueueBuffer")
		purego.RegisterLibFunc(&startQueue, at, "AudioQueueStart")
		purego.RegisterLibFunc(&dispose, at, "AudioQueueDispose")
		inputCallback = purego.NewCallback(func(_ uintptr, q uintptr, b *queueBuffer, _ uintptr, _ uint32, _ uintptr) { audioCallback(q, b, true) })
		outputCallback = purego.NewCallback(func(_ uintptr, q uintptr, b *queueBuffer) { audioCallback(q, b, false) })
		return true
	})
)

func four(s string) uint32 {
	return uint32(s[0])<<24 | uint32(s[1])<<16 | uint32(s[2])<<8 | uint32(s[3])
}

const utf8Encoding = 0x08000100

func stringProperty(id uint32, key string) string {
	var ref uintptr
	size := uint32(8)
	if getData(id, &address{four(key), four("glob"), 0}, 0, 0, &size, unsafe.Pointer(&ref)) != 0 || ref == 0 {
		return ""
	}
	defer cfRelease(ref)
	var buf [2048]byte
	if !cfText(ref, &buf[0], int64(len(buf)), utf8Encoding) {
		return ""
	}
	for i, b := range buf {
		if b == 0 {
			return string(buf[:i])
		}
	}
	return ""
}
func enumerate() (inventory, error) {
	inv := emptyInventory()
	if !loadAudio() {
		return inv, noDevice
	}
	for _, scope := range []string{"inpt", "outp"} {
		var def uint32
		size := uint32(4)
		key := "dIn "
		if scope == "outp" {
			key = "dOut"
		}
		getData(1, &address{four(key), four("glob"), 0}, 0, 0, &size, unsafe.Pointer(&def))
		all := address{four("dev#"), four("glob"), 0}
		if getSize(1, &all, 0, 0, &size) != 0 || size < 4 {
			continue
		}
		ids := make([]uint32, size/4)
		if getData(1, &all, 0, 0, &size, unsafe.Pointer(&ids[0])) != 0 {
			continue
		}
		for _, id := range ids {
			streams := address{four("stm#"), four(scope), 0}
			if getSize(id, &streams, 0, 0, &size) != 0 || size == 0 {
				continue
			}
			uid := stringProperty(id, "uid ")
			if uid == "" {
				continue
			}
			d := endpoint{portID(scope+"-", uid), stringProperty(id, "lnam"), "", def == id, uid}
			if scope == "inpt" {
				d.Kind = "microphone"
				inv.Inputs = append(inv.Inputs, d)
			} else {
				inv.Outputs = append(inv.Outputs, d)
			}
		}
	}
	return inv, nil
}
func restricted() bool {
	av, err := purego.Dlopen("/System/Library/Frameworks/AVFoundation.framework/AVFoundation", purego.RTLD_NOW)
	if err != nil {
		return false
	}
	defer purego.Dlclose(av)
	media := cfCreate(0, "soun", utf8Encoding)
	defer cfRelease(media)
	status := objc.Send[int64](objc.ID(objc.GetClass("AVCaptureDevice")), objc.RegisterName("authorizationStatusForMediaType:"), media)
	return status == 1 || status == 2
}
func audioCallback(q uintptr, b *queueBuffer, input bool) {
	v, ok := queues.Load(q)
	if !ok {
		return
	}
	state := v.(*queueState)
	if !input {
		b.size = b.capacity
	}
	state.process(unsafe.Slice(b.data, b.size/2))
	if enqueue(q, b, 0, 0) != 0 {
		select {
		case state.failed <- audioFailed:
		default:
		}
	}
}
func openAudio(d endpoint, process deviceIO) (audioHandle, error) {
	input := d.Kind != ""
	if input && restricted() {
		return audioHandle{}, denied
	}
	format := asbd{48000, four("lpcm"), 12, 4, 1, 4, 2, 16, 0}
	newQueue, cb := newOutputQueue, outputCallback
	if input {
		newQueue, cb = newInputQueue, inputCallback
	}
	var q uintptr
	if newQueue(&format, cb, 0, 0, 0, 0, &q) != 0 {
		return audioHandle{}, audioFailed
	}
	closeQueue := func() { queues.Delete(q); dispose(q, true) }
	uid := cfCreate(0, d.native, utf8Encoding)
	defer cfRelease(uid)
	if setProperty(q, four("aqcd"), unsafe.Pointer(&uid), 8) != 0 {
		closeQueue()
		return audioHandle{}, noDevice
	}
	failed := make(chan error, 1)
	queues.Store(q, &queueState{process, failed})
	for range 3 {
		var b *queueBuffer
		if allocate(q, 3840, &b) != 0 {
			closeQueue()
			return audioHandle{}, audioFailed
		}
		if !input {
			clear(unsafe.Slice(b.data, b.capacity/2))
			b.size = b.capacity
		}
		if enqueue(q, b, 0, 0) != 0 {
			closeQueue()
			return audioHandle{}, audioFailed
		}
	}
	if status := startQueue(q, 0); status != 0 {
		closeQueue()
		if input && (restricted() || status == -66676) {
			return audioHandle{}, denied
		}
		if status == -66680 || uint32(status) == four("nope") {
			return audioHandle{}, occupied
		}
		return audioHandle{}, audioFailed
	}
	return audioHandle{closeQueue, failed}, nil
}
