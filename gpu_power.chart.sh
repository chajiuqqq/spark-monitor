#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-or-later
#
# GPU 功耗（瓦）采集。
# netdata 1.43 的 python.d/nvidia_smi 不采集功耗，这里用 charts.d 补上。
# 注意：charts.d 要求所有函数和全局变量以模块名 gpu_power_ 开头。

gpu_power_check() {
  command -v nvidia-smi >/dev/null 2>&1 || return 1
  nvidia-smi --query-gpu=power.draw --format=csv,noheader >/dev/null 2>&1 || return 1
  return 0
}

gpu_power_create() {
  cat << EOF
CHART gpu_power.gpu0_power '' "GPU 0 Power" "Watt" gpu gpu_power line $((gpu_power_priority)) $gpu_power_update_every '' '' 'gpu_power'
DIMENSION power '' absolute 1 1
EOF
  return 0
}

gpu_power_update() {
  gpu_power_value=$(nvidia-smi --query-gpu=power.draw --format=csv,noheader,nounits 2>/dev/null | head -n 1 | tr -d ' ')

  case "${gpu_power_value}" in
    ''|*[!0-9.]*) return 1 ;;
  esac

  cat << VALUESEOF
BEGIN gpu_power.gpu0_power $1
SET power = ${gpu_power_value}
END
VALUESEOF

  return 0
}
