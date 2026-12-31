; T-T Single-Installer Setup Hook (NSIS)
; Prepares persistent VM & standalone OS storage folders under %LOCALAPPDATA%\T-T
; and preserves all existing QCOW2 disks, T-T OS ISOs, backups, and configs on update/reinstall/uninstall.
!macro customInstall
  CreateDirectory "$LOCALAPPDATA\T-T"
  CreateDirectory "$LOCALAPPDATA\T-T\vm"
  CreateDirectory "$LOCALAPPDATA\T-T\vm\disks"
  CreateDirectory "$LOCALAPPDATA\T-T\vm\disks\snapshots"
  CreateDirectory "$LOCALAPPDATA\T-T\vm\iso"
  CreateDirectory "$LOCALAPPDATA\T-T\vm\backups"
  CreateDirectory "$LOCALAPPDATA\T-T\vm\config"
  CreateDirectory "$LOCALAPPDATA\T-T\os"
  CreateDirectory "$LOCALAPPDATA\T-T\os\iso"
  CreateDirectory "$LOCALAPPDATA\T-T\os\build"
  CreateDirectory "$LOCALAPPDATA\T-T\qemu"
  CreateDirectory "$LOCALAPPDATA\T-T\logs"
  CreateDirectory "$LOCALAPPDATA\T-T\config"
!macroend
