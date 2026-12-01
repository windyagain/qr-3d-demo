# 3D 展厅 · 扫码登录

电脑扫码登录和 Android App 共用一个 Three.js 展厅，只展示「浅湾」一个场景：清透浅水里停着系在木桩上的钓鱼小船，岸边有沙滩、卵石和草，水下有石头、水草和游鱼。轻点水面泛起涟漪，拖动环看，桌面支持上下拖动调整俯角和滚轮缩放。水面用屏幕空间折射、按水层厚度的吸收和天空反射合成，水下物件叠加焦散和日照阴影。Three.js 0.180.0 随项目提供，渲染无需连接 CDN。

## 本地验收

电脑和手机需要处于可互访的同一局域网。交付版 APK 已预设 `http://192.168.0.101:8010`。

```bash
uv sync --locked
uv run python app.py --listen 0.0.0.0 --port 8010 --origin http://192.168.0.101:8010 --quick-demo
```

1. 电脑打开 `http://192.168.0.101:8010` 即可浏览展厅。要验收扫码时，点「扫码登录测试」进入二维码页面。
2. Android 安装 `dist/qr-3d-demo.apk`，打开「3D 展厅」，点「登录演示账号」。App 内会进入展厅。
3. 点「扫码登录电脑」，允许相机权限，扫码并在 App 内点「确认登录电脑」。
4. 电脑自动进入展厅。App 可点「返回手机展厅」继续体验。

局域网 IPv4 改变时，调整服务的 `--origin` 并按同一个地址重建 APK。也可以先用两份独立的浏览器会话验收：电脑打开 `/login`，手机打开 `/mobile` 后使用系统相机扫码，并在登录时用的浏览器里打开确认页。展厅需要 WebGL 2。

## 运行模式

账号固定为 `demo`。本地验收用显式开启的 `--quick-demo`，可一键登录，只接受回环或私有 IPv4 地址作为配置的 Origin。公网展厅使用 HTTPS，部署环境通过 `QR_DEMO_ONE_TAP=1` 开启一键登录。任何访问者都可进入这个只用于公开展厅的演示账号。若演示需要口令模式，关闭该变量并设置 `QR_DEMO_PASSWORD`。项目没有注册和邮件流程。

公网反代可保留 `/qr-3d` 路径，服务用 `--origin https://peter-pan.website --prefix /qr-3d` 启动。桌面首页是 `/qr-3d/`，扫码入口是 `/qr-3d/login`。Android 构建同时设置 `DEMO_APP_ORIGIN=https://peter-pan.website` 和 `DEMO_APP_PREFIX=/qr-3d`。

## Android 构建

需要 JDK 17 或 21、Android SDK Platform 35、Build Tools 35.0.1，以及 Python 3。配置 `JAVA_HOME` 和 `ANDROID_SDK_ROOT` 后执行：

```bash
DEMO_APP_ORIGIN=http://192.168.0.101:8010 ./android/build.sh
```

输出是 `dist/qr-3d-demo.apk`，采用侧载用调试签名。App 用 WebView 显示展厅和登录页面，用 Android 相机与 ZXing 扫码。扫码结果的源地址须与打包配置一致，确认请求在 App 内完成。

## 测试

```bash
uv run --locked python -m unittest discover -s tests -v
```

Three.js 和 ZXing 的许可分别随 Web 资源和 APK 打包。应用数据和本地签名密钥已列入 `.gitignore`。
