"""PyInstaller entry point for the packaged engine (ephoto-engine / ephoto-engine.exe)."""
import multiprocessing
import sys

from ephoto_engine.__main__ import main

if __name__ == "__main__":
    multiprocessing.freeze_support()
    sys.exit(main())
