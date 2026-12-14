# RNNoise Model For arnndn

将 `bd.rnnn` 放到本目录下，供 `ffmpeg arnndn` 使用。

默认查找顺序：

1. 打包后 `resources/rnnoise-models/bd.rnnn`
2. 开发态 `apps/desktop/vendor/rnnoise-models/bd.rnnn`

## 项目启动前环境安装脚本（本地开发）

在仓库根目录执行：

```bash
#!/usr/bin/env bash
set -euo pipefail

ROOT="/Users/xiaoyao/Documents/Projects/view-point"
cd "$ROOT"

echo "== 1) 安装 JS 依赖 =="
yarn install

echo "== 2) 准备 Demucs 运行时（可选，但推荐） =="
mkdir -p apps/desktop/vendor/demucs-runtime
python3 -m venv apps/desktop/vendor/demucs-runtime/venv
"apps/desktop/vendor/demucs-runtime/venv/bin/python" -m pip install --upgrade pip setuptools wheel
"apps/desktop/vendor/demucs-runtime/venv/bin/python" -m pip install \
  "numpy<2" \
  "demucs==4.0.1" \
  "torch==2.2.2" \
  "torchaudio==2.2.2" \
  "soundfile"
"apps/desktop/vendor/demucs-runtime/venv/bin/python" -c "import numpy, torch, torchaudio, demucs; print('demucs-env-ok', numpy.__version__)"

echo "== 3) 放置 arnndn 模型文件 =="
mkdir -p apps/desktop/vendor/rnnoise-models
echo "请将真实的 bd.rnnn 放到：apps/desktop/vendor/rnnoise-models/bd.rnnn"

echo "== 4) 启动项目 =="
echo "yarn dev"
```

## 快速自检命令

```bash
# ffmpeg 是否支持 arnndn
./node_modules/ffmpeg-static/ffmpeg -filters | grep arnndn

# Demucs 是否可用
./apps/desktop/vendor/demucs-runtime/venv/bin/python -m demucs --help

# torchaudio 后端是否可用（应至少包含 soundfile）
./apps/desktop/vendor/demucs-runtime/venv/bin/python - <<'PY'
import torchaudio
print(torchaudio.list_audio_backends())
PY
```

