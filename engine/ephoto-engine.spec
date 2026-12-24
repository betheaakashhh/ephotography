# -*- mode: python ; coding: utf-8 -*-
# PyInstaller spec for the ePhotography engine.
# Build with:  node scripts/build-engine.mjs   (or: pyinstaller --noconfirm ephoto-engine.spec)
# Output:      engine/dist/ephoto-engine/  (onedir - starts fast, no unpacking on every launch)
from PyInstaller.utils.hooks import collect_dynamic_libs

binaries = []
for pkg in ("onnxruntime", "cv2"):
    try:
        binaries += collect_dynamic_libs(pkg)
    except Exception:
        pass

a = Analysis(
    ["run_engine.py"],
    pathex=["."],
    binaries=binaries,
    datas=[("assets/face_yunet.onnx", "assets")],
    hiddenimports=["pillow_heif", "psutil", "PIL.ImageCms"],  # ImageCms = print colour (LittleCMS)
    excludes=[
        "tkinter", "matplotlib", "scipy", "pandas", "IPython", "notebook",
        "pytest", "setuptools", "pip", "torch", "tensorflow",
    ],
    noarchive=False,
)
pyz = PYZ(a.pure)
exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name="ephoto-engine",
    debug=False,
    strip=False,
    upx=False,
    # stdio is the JSON-RPC channel, so it must be a console binary.
    # Electron spawns it with windowsHide, so no console window appears.
    console=True,
)
coll = COLLECT(
    exe,
    a.binaries,
    a.datas,
    strip=False,
    upx=False,
    name="ephoto-engine",
)
