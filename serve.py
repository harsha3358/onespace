"""Convenience launcher that works from any folder:  python path/to/onespace/serve.py [--port 8750] [--data DIR]"""
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
if "--data" not in sys.argv and "ONESPACE_DATA" not in os.environ:
    sys.argv += ["--data", os.path.join(HERE, "data")]

from onespace_server.__main__ import main  # noqa: E402

main()
