#!/usr/bin/env python3
"""节点监控站点：从主节点 netdata（parent）读取各节点指标，聚合后提供 JSON API 与静态页面。

只依赖标准库。部署在主节点（netdata parent），数据全部来自 netdata：
  - 当前值：/host/<node>/api/v1/allmetrics?format=prometheus（每 2 秒轮询）
  - 历史值：/host/<node>/api/v1/data?chart=<id>&after=-<秒>&format=json（按需 + 缓存）

功耗（瓦）由 charts.d 模块 gpu_power.chart.sh 采集（netdata 1.43 的
python.d/nvidia_smi 不采集功耗）。
"""
import json
import os
import re
import socket
import threading
import time
import urllib.error
import urllib.request
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, quote, urlparse

HERE = os.path.dirname(os.path.abspath(__file__))
NETDATA = os.environ.get("ND_NETDATA_URL", "http://127.0.0.1:19999").rstrip("/")
# 浏览器打开 netdata 面板用的地址（只用于页面上的跳转链接）
NETDATA_PUBLIC_URL = os.environ.get("ND_NETDATA_PUBLIC_URL", NETDATA).rstrip("/")
PORT = int(os.environ.get("ND_SITE_PORT", "8080"))
POLL_INTERVAL = 2


def _nodes_from_env():
    """ND_NODES=node1,node2,...；未设置时默认只监控本机。"""
    raw = os.environ.get("ND_NODES", "").strip()
    if raw:
        return [n.strip() for n in raw.split(",") if n.strip()]
    return [socket.gethostname()]


NODES = _nodes_from_env()

LABEL_RE = re.compile(r'(\w+)="([^"]*)"')
GPU_RE = re.compile(r"^nvidia_smi\.gpu(\d+)_(\w+)$")
POWER_RE = re.compile(r"^gpu_power\.gpu(\d+)_power$")
SENSOR_RE = re.compile(r"^sensors\.(.+?)_temperature$")
FAN_RE = re.compile(r"^sensors\.(.+?)_fan$")

WANTED = ("nvidia_smi", "gpu_power", "sensors", "system.ram")


# ---------------------------------------------------------------- netdata 读取


def http_get(url, timeout=8):
    with urllib.request.urlopen(url, timeout=timeout) as resp:
        return resp.read().decode("utf-8", "replace")


def parse_allmetrics(text):
    """把 allmetrics 的 prometheus 文本解析成 {chart_id: {dim: value}}。"""
    charts = {}
    for line in text.splitlines():
        if not line or line[0] == "#" or 'chart="' not in line:
            continue
        if not any(w in line for w in WANTED):
            continue
        head, _, rest = line.partition("}")
        _, _, labels_part = head.partition("{")
        labels = dict(LABEL_RE.findall(labels_part))
        chart = labels.get("chart")
        dim = labels.get("dimension")
        if not chart or not dim:
            continue
        parts = rest.split()
        if not parts:
            continue
        try:
            value = float(parts[0])
        except ValueError:
            continue
        entry = charts.setdefault(chart, {})
        entry[dim] = value
        if labels.get("family"):
            entry["__family__"] = labels["family"]
    return charts


def fetch_series(host, chart, seconds, points):
    """返回 (ts 列表, {dim: 值列表})；失败时返回 ([], {})。"""
    url = "%s/host/%s/api/v1/data?chart=%s&after=-%d&points=%d&format=json" % (
        NETDATA,
        host,
        urllib.parse.quote(chart, safe=""),
        seconds,
        points,
    )
    try:
        payload = json.loads(http_get(url))
    except (urllib.error.URLError, ValueError, OSError):
        return [], {}

    labels = payload.get("labels") or []
    rows = payload.get("data") or []
    if not labels or not rows:
        return [], {}

    ts = [row[0] for row in rows]
    dims = {}
    for i, name in enumerate(labels):
        if name == "time":
            continue
        dims[name] = [row[i] if i < len(row) else None for row in rows]
    return ts, dims


def merge(series_list, mode="sum"):
    """把多个 (ts, 值列表) 按时间戳合并。"""
    acc = {}
    for ts, values in series_list:
        for t, v in zip(ts, values):
            if v is None:
                continue
            if t not in acc:
                acc[t] = v
            elif mode == "sum":
                acc[t] += v
            else:
                acc[t] = max(acc[t], v)
    keys = sorted(acc)
    return keys, [acc[k] for k in keys]


# ---------------------------------------------------------------- 节点状态


def build_latest(host, charts):
    gpus = {}

    def gpu(idx):
        return gpus.setdefault(
            idx,
            {
                "index": idx,
                "name": None,
                "power": None,
                "temp": None,
                "util": None,
                "mem_util": None,
                "clock": None,
            },
        )

    for chart, dims in charts.items():
        m = GPU_RE.match(chart)
        if m:
            idx, metric = int(m.group(1)), m.group(2)
            g = gpu(idx)
            family = dims.get("__family__") or ""
            if family.startswith("gpu") and " " in family:
                g["name"] = family.split(" ", 1)[1]
            if metric == "temperature":
                g["temp"] = dims.get("temp")
            elif metric == "gpu_utilization":
                g["util"] = dims.get("utilization")
            elif metric == "mem_utilization":
                g["mem_util"] = dims.get("utilization")
            elif metric == "clocks":
                g["clock"] = dims.get("sm") or dims.get("graphics")
            continue

        m = POWER_RE.match(chart)
        if m:
            gpu(int(m.group(1)))["power"] = dims.get("power")

    temps, fans = [], []
    fan_seen = {}
    for chart, dims in charts.items():
        m = SENSOR_RE.match(chart)
        if m:
            sensor = m.group(1).split("-")[0]
            for dim, value in dims.items():
                if dim == "__family__":
                    continue
                temps.append({"name": sensor, "dim": dim, "c": value})
            continue

        m = FAN_RE.match(chart)
        if m:
            sensor = m.group(1).split("-")[0]
            for dim, value in dims.items():
                if dim == "__family__":
                    continue
                fan_seen[sensor] = fan_seen.get(sensor, 0) + 1
                fans.append(
                    {
                        "name": sensor,
                        "label": "%s %d" % (sensor, fan_seen[sensor]),
                        "rpm": int(value),
                    }
                )

    ram = charts.get("system.ram") or {}
    used = ram.get("used")
    free = ram.get("free")
    cached = ram.get("cached") or 0
    buffers = ram.get("buffers") or 0
    if used is not None and free is not None:
        total = used + free + cached + buffers
        mem = {
            "total_kb": int(total * 1024),
            "used_kb": int(used * 1024),
            "avail_kb": int((free + cached + buffers) * 1024),
        }
    else:
        mem = {"total_kb": None, "used_kb": None, "avail_kb": None}

    return {
        "host": host,
        "ts": int(time.time()),
        "gpu": [gpus[i] for i in sorted(gpus)],
        "mem": mem,
        "temps": temps,
        "fans": fans,
    }


class Node:
    def __init__(self, name):
        self.name = name
        self.lock = threading.Lock()
        self.latest = None
        self.last_ok = 0.0
        self.error = None

    def poll(self):
        url = "%s/host/%s/api/v1/allmetrics?format=prometheus" % (
            NETDATA,
            quote(self.name, safe=""),
        )
        try:
            charts = parse_allmetrics(http_get(url))
            latest = build_latest(self.name, charts)
        except Exception as exc:  # noqa: BLE001 - 单节点失败不影响其他节点
            with self.lock:
                self.error = str(exc)[:200]
            return
        with self.lock:
            self.latest = latest
            self.last_ok = time.time()
            self.error = None

    def state(self):
        with self.lock:
            return self.latest, self.last_ok, self.error


NODES_STATE = {name: Node(name) for name in NODES}


def poll_loop():
    while True:
        started = time.time()
        for node in NODES_STATE.values():
            node.poll()
        elapsed = time.time() - started
        time.sleep(max(0.2, POLL_INTERVAL - elapsed))


# ---------------------------------------------------------------- 历史序列缓存


class Cache:
    def __init__(self, ttl):
        self.ttl = ttl
        self.lock = threading.Lock()
        self.data = {}

    def get(self, key, producer):
        now = time.time()
        with self.lock:
            hit = self.data.get(key)
            if hit and now - hit[0] < self.ttl:
                return hit[1]
        value = producer()
        with self.lock:
            self.data[key] = (now, value)
        return value


OVERVIEW_CACHE = Cache(30)
DETAIL_CACHE = Cache(10)


def series_for(host, seconds, points):
    """返回 {metric: {"ts": [...], "v": [...]}}，来自 netdata 历史数据。"""
    latest, _, _ = NODES_STATE[host].state()
    gpu_indices = [g["index"] for g in (latest or {}).get("gpu", [])] or [0]

    power_parts = []
    temp_parts = []
    for idx in gpu_indices:
        ts, dims = fetch_series(host, "gpu_power.gpu%d_power" % idx, seconds, points)
        power_parts.append((ts, dims.get("power") or []))
        ts, dims = fetch_series(host, "nvidia_smi.gpu%d_temperature" % idx, seconds, points)
        temp_parts.append((ts, dims.get("temp") or []))

    p_ts, p_v = merge(power_parts, "sum")
    t_ts, t_v = merge(temp_parts, "max")

    m_ts, m_v = [], []
    ts, dims = fetch_series(host, "system.ram", seconds, points)
    if ts:
        used = dims.get("used") or []
        free = dims.get("free") or []
        cached = dims.get("cached") or []
        buffers = dims.get("buffers") or []
        for i in range(len(ts)):
            u = used[i] if i < len(used) else None
            f = free[i] if i < len(free) else None
            if u is None or f is None:
                continue
            c = cached[i] if i < len(cached) and cached[i] else 0
            b = buffers[i] if i < len(buffers) and buffers[i] else 0
            total = u + f + c + b
            if total <= 0:
                continue
            m_ts.append(ts[i])
            m_v.append(u / total * 100.0)

    # netdata 的 data API 按时间倒序返回，统一成升序
    if m_ts:
        pairs = sorted(zip(m_ts, m_v))
        m_ts = [p[0] for p in pairs]
        m_v = [p[1] for p in pairs]

    return {
        "power": {"ts": p_ts, "v": p_v},
        "temp": {"ts": t_ts, "v": t_v},
        "mem": {"ts": m_ts, "v": m_v},
    }


def node_payload(host, seconds, points, cache):
    node = NODES_STATE.get(host)
    if node is None:
        return None
    latest, last_ok, error = node.state()
    series = cache.get(
        (host, seconds, points),
        lambda: series_for(host, seconds, points),
    )
    return {
        "host": host,
        "online": bool(last_ok) and (time.time() - last_ok) < 15,
        "last_ok": last_ok,
        "error": error,
        "latest": latest,
        "series": series,
    }


# ---------------------------------------------------------------- HTTP


def _int_arg(query, key, default):
    try:
        return int(query.get(key, [default])[0])
    except (TypeError, ValueError, IndexError):
        return default


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=HERE, **kwargs)

    def log_message(self, fmt, *args):  # 关闭访问日志
        pass

    def _json(self, obj, code=200):
        body = json.dumps(obj).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        parsed = urlparse(self.path)
        query = parse_qs(parsed.query)

        if parsed.path == "/api/nodes":
            self._json([node_payload(h, 300, 150, OVERVIEW_CACHE) for h in NODES])
            return

        if parsed.path.startswith("/api/node/"):
            name = parsed.path[len("/api/node/"):]
            if name not in NODES_STATE:
                self._json({"error": "unknown node"}, 404)
                return
            seconds = max(60, _int_arg(query, "seconds", 1800))
            points = max(30, _int_arg(query, "points", 600))
            self._json(node_payload(name, seconds, points, DETAIL_CACHE))
            return

        if parsed.path == "/api/config":
            self._json(
                {
                    "nodes": NODES,
                    "poll": POLL_INTERVAL,
                    "netdata_url": NETDATA_PUBLIC_URL,
                }
            )
            return

        super().do_GET()


def main():
    threading.Thread(target=poll_loop, daemon=True).start()
    server = ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
    print("nd-site serving on 0.0.0.0:%d (netdata: %s)" % (PORT, NETDATA), flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
