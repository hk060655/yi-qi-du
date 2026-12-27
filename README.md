# 一起读

面向手机的英文绘本共读原型。《A Kite for Bao》和《The Moonlight Seed》各有四页，文字和插画均为本项目原创。两本书都可以直接播放示例音色。

## 试用

1. 用手机浏览器打开同一 Wi-Fi 的 HTTPS 录音链接，点「开始录音」。请长辈本人念屏幕上的中文，点「结束录音」，试听并确认同意后保存。
2. 保存声音后，Mac 会在后台逐页准备书架里的朗读。书架会显示准备进度。点到尚未就绪的页面时，Mac 会优先处理这一页。
3. 用「上一页」「下一页」翻页，或点下方的圆点。点当前声音可以切换示例朗读，或删除保存在浏览器里的录音。

原始录音保存在当前浏览器。为了生成朗读，浏览器会将录音发到运行原型的 Mac。Mac 在内存里处理录音，将生成的逐页音频缓存在 `.runtime/narration-v1/`。已准备好的页面可以反复播放，删除声音时也会删除相应的本机音频缓存。

## AI Builders 网页录音试用

根目录的 Dockerfile 启动网页录音版，由 AI Builders 提供 HTTPS。手机用户可以在页面录音、试听、保存或删除。录音保存在当前浏览器，两本绘本使用示例朗读。

## 本地运行

需要 Node.js 20+。先执行 `npm ci`，再执行 `npm start`，然后打开 [http://localhost:4173](http://localhost:4173)。

使用家人音色需要 Apple Silicon Mac、可以访问 Metal 的终端、Python 3.10+，以及约 2 GB 的首次下载空间。以下命令适用于已安装 Python 3.13 的环境。

```sh
python3.13 -m venv .venv
.venv/bin/python -m pip install --upgrade pip
.venv/bin/python -m pip install -r requirements.txt
HF_HOME="$PWD/.runtime/hf" HF_HUB_DISABLE_IMPLICIT_TOKEN=1 .venv/bin/python -c 'from huggingface_hub import snapshot_download; snapshot_download("mlx-community/Qwen3-TTS-12Hz-0.6B-Base-4bit", local_dir=".runtime/model", allow_patterns=["*.json", "*.safetensors", "*.txt", "*.model", "*.tiktoken"])'
npm start
```

等终端显示语音引擎已就绪即可朗读。模型按书架中保存的英文原文逐页合成。 [Qwen3-TTS 模型](https://huggingface.co/mlx-community/Qwen3-TTS-12Hz-0.6B-Base-4bit) · [MLX Audio](https://pypi.org/project/mlx-audio/0.6.13/)

### 导入家里的绘本

在 Mac 上先执行 `npm run setup:book-import`，再启动本地版。在书架点「导入绘本」，选择书页照片或 PDF，核对英文、调整页序，再点「保存绘本」。书页识别和保存都在运行原型的 Mac 上完成。私有书架保存在 `.runtime/private-books/`。已有家人声音时，保存新书也会启动后台朗读准备。

## 手机首次开启网页录音

手机和 Mac 连同一 Wi-Fi。浏览器需要信任本地 HTTPS 证书才能调用麦克风。 [浏览器麦克风访问条件](https://developer.mozilla.org/en-US/docs/Web/API/MediaDevices/getUserMedia)

1. iPhone 用隔空投送接收 Mac 生成的 `一起读-本地录音.mobileconfig`。在「设置」里点「已下载描述文件」并安装，再到「通用」→「关于本机」→「证书信任设置」，开启「一起读本地录音」的信任。 [安装描述文件](https://support.apple.com/zh-cn/102400) · [信任证书](https://support.apple.com/zh-cn/102390)
2. Android 用受信任的文件传输方式接收 `一起读-本地录音.cer`，在系统设置中安装为 CA 证书。菜单名因机型而异。 [Android 证书安装指引](https://support.google.com/pixelphone/answer/2844832)
3. 打开终端打印的「同一 Wi-Fi 网页录音」链接，点「开始录音」，并在浏览器提示时允许麦克风。旧的 HTTP 链接中也可以从「开启网页录音」跳到这个入口。

在新的 Mac 或 Wi-Fi 上，可用实际的局域网 IP 重新准备证书。下面的地址仅作示例。

```sh
node setup-local-https.mjs 192.168.1.20
HOST=0.0.0.0 npm start
```

描述文件和证书保存在 `.runtime/local-https/`。iPhone 上试用结束后，可在「设置」→「通用」→「VPN 与设备管理」移除「一起读本地录音」描述文件。 [移除描述文件](https://support.apple.com/zh-cn/guide/iphone/iph6c493b19/ios)

## 插画

[插画目录](public/art/)内的插画通过内置 ImageGen 生成，再裁切和压缩为网页用的 WebP。首页插画是奶奶和孩子坐在紫色调窗边共读的水粉画。《A Kite for Bao》是小熊和奶奶在风里放红风筝的四幕故事。《The Moonlight Seed》是戴黄围巾的小兔找种子、浇水、等待种子发芽和看花开的四幕故事。两本书采用纸张质感的水粉和彩铅插画，画面不带文字。
## 公网 API 试用

公网容器默认提供浏览器录音和示例配音。试用后端在服务端同时收到以下配置时启用。

| 变量 | 配置 |
| --- | --- |
| `AI_BUILDER_TOKEN` | AI Builders 注入，用于调用 Gemini Flash |
| `DASHSCOPE_API_KEY` | 新加坡百炼工作空间的密钥，由托管方通过其服务端密钥渠道注入 |
| `DASHSCOPE_WORKSPACE_ID` | 新加坡百炼工作空间 ID |
| `YIQIDU_TRIAL_PASSWORD` | 沿用已有的服务端密钥，至少 24 个字符，用于签发浏览器凭据 |
| `YIQIDU_DATA_DIR` | 可选的私有数据目录。Railway 默认使用挂载卷目录 |

AI Builders 的普通部署参数仅适合非机密配置。请向课程团队询问服务端密钥注入渠道，再在那里填写密钥和试用密码。本机测试云端流程时，可以将这些变量和 `APP_MODE=recording-preview` 一起存入本地已忽略的 `.env`，用 `node --env-file=.env server.mjs` 启动。该文件含密钥，请限制为当前用户可读写。

公网试用无需登录。书架上的绘本与新上传的书对所有访客可见，访客只能删除自己上传的书。录音者明确授权后，百炼处理中文样本并创建音色，服务端随后生成《小熊的红风筝》的四页英文。浏览器凭据用于保护家人音色与逐页音频。公网整站每日最多合成 10,000 字符、创建 10 个音色、识别 30 张照片和保存 10 本书。达到上限时仍可播放已生成的音频。

在 Railway 可将持久化卷挂载到 `/yiqidu-data`，并配置 `RAILWAY_RUN_UID=0`。启动程序只用初始权限设置卷的属主，随后切换到普通用户运行 Node。云端使用该卷保存书架、音色关联和缓存。
