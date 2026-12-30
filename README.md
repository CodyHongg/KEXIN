# 刻·心 | KEXIN — The Art of Leathercraft

**[在线手作](https://codyhongg.github.io/KEXIN/)** · **[Play in English](https://codyhongg.github.io/KEXIN/?lang=en)** · [离线单文件 / Offline edition](https://github.com/CodyHongg/KEXIN/releases/latest/download/KEXIN.html)

[![刻·心的木质工坊，窗外下着雨](docs/cover.jpg)](https://codyhongg.github.io/KEXIN/)

在窗边的木桌上润湿一张皮革，沿着亮线刻出云纹、卷草纹或盘长结纹。落刀偏了，可以把那一笔变成叶纹。敲印、染色、上油，最后给作品取个名字。

In a small 3D workshop, carve a cloud, a curling vine or an endless knot into leather. A stray cut can become a leaf. Add stamps and colour, oil the surface and give the finished piece a name.

## 玩法 / How to play

- 选「轻松手作」体验简化流程，或选「自由手作」亲手完成每一道工序。鼠标或手指拖动工具。刻线卡住时，寻找发亮的缺口。
- Pick the guided or manual mode. Drag with a mouse or a finger. Look for glowing gaps if carving progress stalls.
- 键盘方向键移动，空格触碰，回车切换工具状态。刻线时用上下键选线，左右键沿线移动。
- Use the arrow keys to move, Space to touch and Enter to toggle contact. While carving, use Up/Down to choose a path and Left/Right to follow it.

![实机演示 / In-game walkthrough](docs/workshop.gif)

## 运行 / Run locally

使用支持 WebGL 2 的新版浏览器，开启图形加速。离线版下载后直接打开 KEXIN.html。源码版请从仓库根目录启动本地服务。

Use a recent browser with WebGL 2 and graphics acceleration. Open the standalone HTML directly, or serve this source tree with Python 3.

```sh
python3 -m http.server 8796 --bind 127.0.0.1
```

[中文](http://127.0.0.1:8796/) · [English](http://127.0.0.1:8796/?lang=en)

## 开发与测试 / Development

- `python3 tools/build_offline.py` builds `../KEXIN.html` with embedded resources and third-party notices.
- `node tools/test-leather.mjs` exercises the three motifs with keyboard and pointer input. Use a recent Node.js release.
- For a fresh browser test, load `tools/playthrough.js` into the game page after the menu appears and run `createPlaythrough().run()`. This completes all three designs and resets to the menu.
- `tools/foley.py` synthesizes rain, cuts and impacts. The original score 细纹 is bundled. Rebuilding it with `tools/compose_workshop.py` requires NumPy and FFmpeg with libmp3lame.

## 权利说明 / Credits

Three.js r170 and meshoptimizer 0.18 are distributed under MIT terms. The bundled fonts use SIL OFL 1.1. See [third-party notices](licenses/).

本仓库公开供体验和阅读，未为游戏原创代码、美术、模型或配乐授予通用开源许可。第三方内容依各自许可使用。

The game is available to play and inspect. No blanket open-source license is granted for the original code, artwork, models or score. Third-party components retain their own licenses.
