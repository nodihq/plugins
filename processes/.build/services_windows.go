package main

import (
	"context"
	"time"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/svc"
	"golang.org/x/sys/windows/svc/mgr"
)

// mgr.Connect and Mgr.OpenService request all access. Ask SCM only for the
// rights needed by the current operation, including read-only enumeration.
func manager(access uint32) (*mgr.Mgr, error) {
	handle, err := windows.OpenSCManager(nil, nil, windows.SC_MANAGER_CONNECT|access)
	if err != nil {
		return nil, serviceError(err)
	}
	return &mgr.Mgr{Handle: handle}, nil
}

func openService(m *mgr.Mgr, name string, access uint32) (*mgr.Service, error) {
	key, err := windows.UTF16PtrFromString(name)
	if err != nil {
		return nil, invalid
	}
	handle, err := windows.OpenService(m.Handle, key, access)
	if err != nil {
		return nil, serviceError(err)
	}
	return &mgr.Service{Name: name, Handle: handle}, nil
}

func serviceError(err error) error {
	switch err {
	case nil:
		return nil
	case windows.ERROR_ACCESS_DENIED:
		return denied
	case windows.ERROR_SERVICE_DOES_NOT_EXIST:
		return missing
	default:
		return failed
	}
}

var serviceStates = map[svc.State]string{
	svc.Stopped: "Stopped", svc.StartPending: "Starting", svc.StopPending: "Stopping",
	svc.Running: "Running", svc.Paused: "Paused", svc.PausePending: "Pausing", svc.ContinuePending: "Resuming",
}

type serviceReader struct{}

func (serviceReader) services(ctx context.Context) ([]service, string, error) {
	m, err := manager(windows.SC_MANAGER_ENUMERATE_SERVICE)
	if err != nil {
		return nil, "", err
	}
	defer m.Disconnect()
	names, err := m.ListServices()
	if err != nil {
		return nil, "", serviceError(err)
	}
	rows := make([]service, 0, len(names))
	for _, name := range names {
		if ctx.Err() != nil {
			return nil, "", ctx.Err()
		}
		row := service{Scope: "system", Name: name}
		if s, err := openService(m, name, windows.SERVICE_QUERY_STATUS); err == nil {
			if status, err := s.Query(); err == nil {
				row.State = serviceStates[status.State]
			}
			s.Close()
		}
		if s, err := openService(m, name, windows.SERVICE_QUERY_CONFIG); err == nil {
			if config, err := s.Config(); err == nil {
				row.Description = config.Description
				if row.Description == "" {
					row.Description = config.DisplayName
				}
				row.Startup = "No"
				if config.StartType == mgr.StartAutomatic {
					row.Startup = "Yes"
				}
			}
			s.Close()
		}
		rows = append(rows, row)
	}
	return rows, "", nil
}

func changeService(ctx context.Context, req serviceRequest) error {
	if req.Scope != "system" {
		return invalid
	}
	m, err := manager(0)
	if err != nil {
		return err
	}
	defer m.Disconnect()
	access := map[string]uint32{
		"start":   windows.SERVICE_START,
		"stop":    windows.SERVICE_STOP,
		"restart": windows.SERVICE_STOP | windows.SERVICE_QUERY_STATUS | windows.SERVICE_START,
	}
	s, err := openService(m, req.Name, access[req.Action])
	if err != nil {
		return err
	}
	defer s.Close()
	if req.Action != "start" {
		status, err := s.Control(svc.Stop)
		if err != nil && err != windows.ERROR_SERVICE_NOT_ACTIVE {
			return serviceError(err)
		}
		if req.Action == "stop" {
			return nil
		}
		for err == nil && status.State != svc.Stopped {
			select {
			case <-ctx.Done():
				return timeout
			case <-time.After(200 * time.Millisecond):
			}
			status, err = s.Query()
			if err != nil {
				return serviceError(err)
			}
		}
	}
	if ctx.Err() != nil {
		return timeout
	}
	return serviceError(s.Start())
}
