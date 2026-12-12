"""Write the API's OpenAPI schema to a file, for the v2 frontend's generated client.

    uv run python scripts/export_openapi.py ../frontend/src/v2/api/openapi.json

Imports the app without starting it (no server, no drive watcher), so it is
safe to run anywhere. ``npm run api:generate`` in ``frontend/`` runs this and
then the client generator.
"""

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from app.main import app  # noqa: E402


def main() -> None:
    if len(sys.argv) != 2:
        raise SystemExit("usage: export_openapi.py OUTPUT.json")
    out = Path(sys.argv[1])
    out.write_text(json.dumps(app.openapi(), indent=2, sort_keys=True) + "\n", encoding="utf-8")
    print(f"wrote {out}")


if __name__ == "__main__":
    main()
