//go:build windows

package notifications

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"

	"github.com/transilvlad/robin-admin/beacon/branding"
)

var (
	shortcutMu        = sync.Mutex{}
	ole32             = windows.NewLazySystemDLL("ole32.dll")
	shell32           = windows.NewLazySystemDLL("shell32.dll")
	shlwapi           = windows.NewLazySystemDLL("shlwapi.dll")
	coCreateInstance  = ole32.NewProc("CoCreateInstance")
	propVariantClear  = ole32.NewProc("PropVariantClear")
	shellChangeNotify = shell32.NewProc("SHChangeNotify")
	duplicateString   = shlwapi.NewProc("SHStrDupW")

	classShellLink   = windows.GUID{Data1: 0x00021401, Data4: [8]byte{0xc0, 0, 0, 0, 0, 0, 0, 0x46}}
	iidShellLink     = windows.GUID{Data1: 0x000214f9, Data4: [8]byte{0xc0, 0, 0, 0, 0, 0, 0, 0x46}}
	iidPersistFile   = windows.GUID{Data1: 0x0000010b, Data4: [8]byte{0xc0, 0, 0, 0, 0, 0, 0, 0x46}}
	iidPropertyStore = windows.GUID{Data1: 0x886d8eeb, Data2: 0x8cf2, Data3: 0x4446, Data4: [8]byte{0x8d, 0x02, 0xcd, 0xba, 0x1d, 0xbd, 0xcf, 0x99}}
	appIDProperty    = propertyKey{Format: windows.GUID{Data1: 0x9f4c2855, Data2: 0x9f79, Data3: 0x4b39, Data4: [8]byte{0xa8, 0xd0, 0xe1, 0xd4, 0x2d, 0xe1, 0xd5, 0xf3}}, ID: 5}
)

type unknown struct {
	vtable *unknownVTable
}

type unknownVTable struct {
	queryInterface, addRef, release uintptr
}

type shellLink struct {
	vtable *shellLinkVTable
}

type shellLinkVTable struct {
	queryInterface, addRef, release                                                uintptr
	getPath, getIDList, setIDList, getDescription, setDescription                  uintptr
	getWorkingDirectory, setWorkingDirectory, getArguments, setArguments           uintptr
	getHotkey, setHotkey, getShowCmd, setShowCmd, getIconLocation, setIconLocation uintptr
	setRelativePath, resolve, setPath                                              uintptr
}

type persistFile struct {
	vtable *persistFileVTable
}

type persistFileVTable struct {
	queryInterface, addRef, release, getClassID, isDirty, load, save uintptr
}

type propertyStore struct {
	vtable *propertyStoreVTable
}

type propertyStoreVTable struct {
	queryInterface, addRef, release, getCount, getAt, getValue, setValue, commit uintptr
}

type propertyKey struct {
	Format windows.GUID
	ID     uint32
}

type propVariant struct {
	kind, reserved1, reserved2, reserved3 uint16
	value                                 unsafe.Pointer
	reserved4                             uintptr
}

func ensureWindowsShortcut() error {
	programs, err := windows.KnownFolderPath(windows.FOLDERID_Programs, 0)
	if err != nil {
		return fmt.Errorf("find the Windows Start Menu: %w", err)
	}
	executable, err := os.Executable()
	if err != nil {
		return fmt.Errorf("find the Beacon executable: %w", err)
	}
	return ensureWindowsShortcutAt(filepath.Join(programs, branding.Name+".lnk"), executable, branding.WindowsAppID)
}

func ensureWindowsShortcutAt(path, executable, appID string) (resultErr error) {
	shortcutMu.Lock()
	defer shortcutMu.Unlock()

	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	if err := windows.CoInitializeEx(0, windows.COINIT_APARTMENTTHREADED|windows.COINIT_DISABLE_OLE1DDE); err != nil && !errors.Is(err, syscall.Errno(1)) {
		return fmt.Errorf("initialize Windows shortcuts: %w", err)
	}
	defer windows.CoUninitialize()

	var link *shellLink
	result, _, _ := syscall.SyscallN(coCreateInstance.Addr(), uintptr(unsafe.Pointer(&classShellLink)), 0,
		windows.CLSCTX_INPROC_SERVER, uintptr(unsafe.Pointer(&iidShellLink)), uintptr(unsafe.Pointer(&link)))
	if err := comError("create Windows shortcut", result); err != nil {
		return err
	}
	defer (*unknown)(unsafe.Pointer(link)).release()

	persistObject, err := (*unknown)(unsafe.Pointer(link)).query(&iidPersistFile)
	if err != nil {
		return err
	}
	defer persistObject.release()
	persist := (*persistFile)(unsafe.Pointer(persistObject))

	info, err := os.Lstat(path)
	if err == nil {
		if !info.Mode().IsRegular() {
			return errors.New("the " + branding.Name + " Start Menu shortcut is not a regular file")
		}
		pathPtr, err := windows.UTF16PtrFromString(path)
		if err != nil {
			return err
		}
		result, _, _ = syscall.SyscallN(persist.vtable.load, uintptr(unsafe.Pointer(persist)), uintptr(unsafe.Pointer(pathPtr)), 0)
		if err := comError("read existing Windows shortcut", result); err != nil {
			return err
		}
		existingID, err := link.appID()
		if err != nil {
			return err
		}
		if existingID != appID {
			return errors.New("the existing " + branding.Name + " Start Menu shortcut is not registered for Beacon; move or remove it")
		}
		var target [32768]uint16
		result, _, _ = syscall.SyscallN(link.vtable.getPath, uintptr(unsafe.Pointer(link)),
			uintptr(unsafe.Pointer(&target[0])), uintptr(len(target)), 0, 0)
		if err := comError("read the Windows shortcut target", result); err != nil {
			return err
		}
		if !strings.EqualFold(filepath.Clean(windows.UTF16ToString(target[:])), filepath.Clean(executable)) {
			return errors.New("the " + branding.Name + " Start Menu shortcut points to a different executable; update or remove it")
		}
		return nil
	}
	if !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("inspect the Windows shortcut: %w", err)
	}

	executablePtr, err := windows.UTF16PtrFromString(executable)
	if err != nil {
		return err
	}
	result, _, _ = syscall.SyscallN(link.vtable.setPath, uintptr(unsafe.Pointer(link)), uintptr(unsafe.Pointer(executablePtr)))
	if err := comError("set the Windows shortcut target", result); err != nil {
		return err
	}
	if err := link.setAppID(appID); err != nil {
		return err
	}

	temp, err := os.CreateTemp(filepath.Dir(path), ".robin-beacon-*.tmp")
	if err != nil {
		return fmt.Errorf("create the Windows shortcut: %w", err)
	}
	tempPath := temp.Name()
	if err := temp.Close(); err != nil {
		return fmt.Errorf("close the Windows shortcut: %w", errors.Join(err, os.Remove(tempPath)))
	}
	defer func() {
		if err := os.Remove(tempPath); err != nil && !errors.Is(err, os.ErrNotExist) {
			resultErr = errors.Join(resultErr, fmt.Errorf("remove temporary Windows shortcut: %w", err))
		}
	}()
	tempPtr, err := windows.UTF16PtrFromString(tempPath)
	if err != nil {
		return err
	}
	result, _, _ = syscall.SyscallN(persist.vtable.save, uintptr(unsafe.Pointer(persist)), uintptr(unsafe.Pointer(tempPtr)), 0)
	if err := comError("save the Windows shortcut", result); err != nil {
		return err
	}
	pathPtr, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return err
	}
	if err := windows.MoveFile(tempPtr, pathPtr); err != nil {
		return fmt.Errorf("install the Windows shortcut without replacing an existing file: %w", err)
	}
	const shellCreate, shellPathWithFlush = 0x00000002, 0x00001005
	syscall.SyscallN(shellChangeNotify.Addr(), shellCreate, shellPathWithFlush, uintptr(unsafe.Pointer(pathPtr)), 0)
	return nil
}

func (u *unknown) query(iid *windows.GUID) (*unknown, error) {
	var object *unknown
	result, _, _ := syscall.SyscallN(u.vtable.queryInterface, uintptr(unsafe.Pointer(u)), uintptr(unsafe.Pointer(iid)), uintptr(unsafe.Pointer(&object)))
	if err := comError("open Windows shortcut properties", result); err != nil {
		return nil, err
	}
	return object, nil
}

func (u *unknown) release() {
	syscall.SyscallN(u.vtable.release, uintptr(unsafe.Pointer(u)))
}

func (link *shellLink) properties() (*propertyStore, error) {
	object, err := (*unknown)(unsafe.Pointer(link)).query(&iidPropertyStore)
	return (*propertyStore)(unsafe.Pointer(object)), err
}

func (link *shellLink) appID() (string, error) {
	properties, err := link.properties()
	if err != nil {
		return "", err
	}
	defer (*unknown)(unsafe.Pointer(properties)).release()
	var value propVariant
	result, _, _ := syscall.SyscallN(properties.vtable.getValue, uintptr(unsafe.Pointer(properties)), uintptr(unsafe.Pointer(&appIDProperty)), uintptr(unsafe.Pointer(&value)))
	if err := comError("read Windows shortcut identity", result); err != nil {
		return "", err
	}
	defer func() {
		syscall.SyscallN(propVariantClear.Addr(), uintptr(unsafe.Pointer(&value)))
	}()
	if value.kind != 31 {
		return "", nil
	}
	return windows.UTF16PtrToString((*uint16)(value.value)), nil
}

func (link *shellLink) setAppID(appID string) error {
	properties, err := link.properties()
	if err != nil {
		return err
	}
	defer (*unknown)(unsafe.Pointer(properties)).release()
	idPtr, err := windows.UTF16PtrFromString(appID)
	if err != nil {
		return err
	}
	var copiedID *uint16
	result, _, _ := syscall.SyscallN(duplicateString.Addr(), uintptr(unsafe.Pointer(idPtr)), uintptr(unsafe.Pointer(&copiedID)))
	if err := comError("prepare Windows shortcut identity", result); err != nil {
		return err
	}
	value := propVariant{kind: 31, value: unsafe.Pointer(copiedID)}
	defer func() {
		syscall.SyscallN(propVariantClear.Addr(), uintptr(unsafe.Pointer(&value)))
	}()
	result, _, _ = syscall.SyscallN(properties.vtable.setValue, uintptr(unsafe.Pointer(properties)), uintptr(unsafe.Pointer(&appIDProperty)), uintptr(unsafe.Pointer(&value)))
	if err := comError("set Windows shortcut identity", result); err != nil {
		return err
	}
	result, _, _ = syscall.SyscallN(properties.vtable.commit, uintptr(unsafe.Pointer(properties)))
	return comError("save Windows shortcut identity", result)
}

func comError(operation string, result uintptr) error {
	if int32(result) < 0 {
		return fmt.Errorf("%s: HRESULT 0x%08x", operation, uint32(result))
	}
	return nil
}
