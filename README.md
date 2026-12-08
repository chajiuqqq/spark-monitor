# spark-monitor

面向 NVIDIA GB10（DGX Spark / FusionXpark 等）集群的轻量监控页面，替代 netdata 复杂界面，只看推理测试关心的指标：**功耗、温度、显存/内存、风扇转速**。

数据全部来自 [Netdata](https://www.netdata.cloud/)（本仓库不采集任何硬件数据），由一个只依赖 Python 标准库的服务端聚合后提供给前端。

## 界面

- **概览**：每台节点一张卡片 —— GPU 温度、功耗、GPU 利用率、统一内存进度条、近 5 分钟温度曲线、风扇转速，2 秒自动刷新。
- **节点详情**（`#/node/<主机名>`）：
  - 节点信息卡 + 跳转对应 Netdata 页面的链接
  - 实时大数字 + 曲线，可在 **功率 / 温度 / 内存** 之间切换
  - 峰值功率、平均功率、GPU 温度、SoC 最高温
  - 显卡表格（功耗、温度、显存进度条），点击行展开时钟/利用率详情
  - 内存与散热：统一内存、风扇转速、SoC 温度区

## 架构

```mermaid
graph LR
    A[节点 A<br/>netdata child] --> P[主节点<br/>netdata parent]
    B[节点 B<br/>netdata child] --> P
    C[节点 C<br/>netdata child] --> P
    P --> S[spark-monitor<br/>:8080<br/>server.py]
    S --> W[浏览器]
```

- 每台节点跑 netdata agent，child 通过 stream 把指标推给主节点（parent）。
- `server.py` 部署在**主节点**，每 2 秒请求各节点的 `allmetrics` 拿当前值；历史曲线按需请求 netdata 的 `data` API（带缓存）。
- 前端是原生 JS/CSS，**无 CDN 依赖**，内网可用。

## 数据来源对照

| 页面指标 | netdata 图表 | 维度 |
|---|---|---|
| GPU 功耗（W） | `gpu_power.gpu0_power` | `power` |
| GPU 温度 | `nvidia_smi.gpu0_temperature` | `temp` |
| GPU 利用率 | `nvidia_smi.gpu0_gpu_utilization` | `utilization` |
| SM 时钟 | `nvidia_smi.gpu0_clocks` | `sm` |
| 统一内存 | `system.ram` | `used` / `free` / `cached` / `buffers` |
| SoC 温度区 | `sensors.acpitz_N-acpi-0_temperature` | `temp1` |
| 风扇转速 | `sensors.acpi_fan-isa-0000_fan` | `fan1` |
| NVMe / 网卡温度 | `sensors.nvme-*`、`sensors.mt7925_phy0-*`、`sensors.mlx5-*` | — |

## 前置条件

1. 各节点已装 netdata 并通过 stream 汇聚到主节点（parent）。
2. 主节点 netdata 的 `[web]` 监听 `0.0.0.0`，否则收不到流式数据。
3. **功耗需要额外采集**：netdata 1.43 的 `python.d/nvidia_smi` 不采集功耗，本仓库提供 charts.d 模块补上（见下）。

## 部署

### 1. 功耗采集（每台节点）

```bash
sudo cp gpu_power.chart.sh /usr/lib/netdata/charts.d/gpu_power.chart.sh
sudo chmod 755 /usr/lib/netdata/charts.d/gpu_power.chart.sh
sudo cp gpu_power.conf /usr/lib/netdata/conf.d/charts.d/gpu_power.conf
sudo systemctl restart netdata
```

> ⚠️ 脚本必须是 **LF 换行**。Windows 上写出的 CRLF 会让 bash 报 `$'\r': 未找到命令`，模块静默失效。仓库已用 `.gitattributes` 强制 LF；从 Windows 拷贝过去后可用 `sed -i 's/\r$//'` 兜底。

验证：

```bash
curl -s 'http://localhost:19999/api/v1/allmetrics?format=prometheus' | grep gpu_power
```

### 2. 站点（主节点）

```bash
sudo mkdir -p /home/devv/nd-site
sudo chown devv:devv /home/devv/nd-site
# 把 server.py / index.html / style.css / app.js 放到 /home/devv/nd-site/
```

编辑 `nd-site.service` 里的环境变量后安装：

```bash
sudo cp nd-site.service /etc/systemd/system/nd-site.service
sudo systemctl daemon-reload
sudo systemctl enable --now nd-site
```

访问 `http://<主节点IP>:8080`。

### 环境变量

| 变量 | 默认值 | 说明 |
|---|---|---|
| `ND_SITE_PORT` | `8080` | 站点监听端口 |
| `ND_NETDATA_URL` | `http://127.0.0.1:19999` | 服务端读取本机 netdata 的地址 |
| `ND_NETDATA_PUBLIC_URL` | 同 `ND_NETDATA_URL` | 浏览器打开 netdata 面板用的地址（主节点对外 IP/域名） |
| `ND_NODES` | 本机 hostname | 要监控的节点名（= netdata 节点名），逗号分隔 |

## 运维命令

```bash
sudo systemctl status nd-site
sudo systemctl restart nd-site
sudo journalctl -u nd-site -f

# API 调试
curl -s http://localhost:8080/api/config
curl -s http://localhost:8080/api/nodes
curl -s 'http://localhost:8080/api/node/<节点名>?seconds=1800'
```

## 修改与重新部署

```bash
scp server.py index.html style.css app.js devv@<主节点>:/home/devv/nd-site/
ssh devv@<主节点> "sudo systemctl restart nd-site"
```

## 新增节点

1. 节点接入 netdata（装包 + 配 stream）。
2. 节点上部署 `gpu_power.chart.sh`（要功耗的话）。
3. 在 `ND_NODES` 里加上节点名，重启 `nd-site`。

## 已知限制

1. **风扇只显示 1 个**：GB10 的 hwmon 里有 2 个 `acpi_fan`，但 netdata 的 `python.d/sensors` 只暴露 1 个（`fan1`）。
2. **没有功耗上限**：`nvidia-smi` 的 `power.limit` 在 GB10 上返回 N/A。
3. **没有独立显存指标**：GB10 是统一内存，`nvidia-smi` 的 `memory.used/total` 全是 N/A，页面用系统内存占用代替，单位 GiB（121.6 GiB ≈ 标称 128 GB）。
4. **无鉴权**：站点和 netdata 面板一样没有登录，仅限内网访问。
5. **历史曲线长度**：详情页取最近 30 分钟，概览曲线取最近 5 分钟；更长历史请看 Netdata 面板。

## 文件说明

| 文件 | 说明 |
|---|---|
| `server.py` | 服务端：轮询 netdata、聚合、提供 JSON API 与静态文件 |
| `index.html` / `style.css` / `app.js` | 前端（原生，无依赖） |
| `gpu_power.chart.sh` / `gpu_power.conf` | netdata charts.d 模块，补功耗采集 |
| `nd-site.service` | systemd 服务单元（示例，部署前改环境变量） |
