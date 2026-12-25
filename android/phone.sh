#!/usr/bin/env bash
# A small phone whose screen is shown pixel for pixel in the recording.
set -euo pipefail
file=$1
set_key() { sed -i "/^$1[ =]/d" "$file"; echo "$1=$2" >> "$file"; }
set_key hw.lcd.width 520
set_key hw.lcd.height 1040
set_key hw.lcd.density 220
set_key hw.keyboard yes
set_key hw.mainKeys no
set_key hw.ramSize 4096
set_key hw.cpu.ncore 3
set_key hw.gpu.enabled yes
set_key hw.gpu.mode swiftshader_indirect
set_key hw.camera.back none
set_key hw.camera.front none
set_key hw.audioInput no
set_key hw.audioOutput no
set_key showDeviceFrame no
set_key skin.dynamic no
set_key skin.name 520x1040
set_key skin.path _no_skin
set_key disk.dataPartition.size 6G
set_key fastboot.forceColdBoot yes
cat "$file"
