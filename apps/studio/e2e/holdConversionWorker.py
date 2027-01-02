"""Hold the first indexed PDF page before publication, leaving DBOS and projection real.

A replacement worker sees the marker and runs normally.
"""

import os
import time
from pathlib import Path

from kei_exp.kie.vision import projection

barrier = Path(os.environ["FREE_REAL_SERVICE_CONVERSION_HOLD"])
project_page = projection.project_page


def held_project_page(page, generation):
    projected = project_page(page, generation)
    entered = barrier / "entered"
    if not entered.exists():
        entered.write_text(str(os.getpid()))
        while not (barrier / "release").exists():
            time.sleep(0.05)
    return projected


projection.project_page = held_project_page

from kei_exp.workflows.cli import main  # noqa: E402 - patch before workflow registration

main()
