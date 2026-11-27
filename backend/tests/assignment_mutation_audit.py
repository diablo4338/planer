"""Isolated assignment admission mutants."""

import sys
from pathlib import Path

from tests.mutation_audit import Mutant, main

MODULE = "app/assignment_service.py"
LIFECYCLE = "tests/test_assignment_eligibility.py::test_http_assignment_lifecycle"
RACE = "tests/test_assignment_eligibility.py::test_assignment_revocation_lock_order"

MUTANTS = (
    Mutant(
        "accept_disabled_account",
        "if enabled is not True:",
        "if enabled is None:",
        (LIFECYCLE,),
        MODULE,
    ),
    Mutant(
        "accept_never_admitted_user",
        "if enabled is not True:",
        "if enabled is False:",
        (LIFECYCLE,),
        MODULE,
    ),
    Mutant(
        "remove_admission_row_lock",
        ".with_for_update(read=True, of=AllowedAccount)",
        "",
        (RACE,),
        MODULE,
    ),
)

if __name__ == "__main__":
    sys.exit(main(Path(sys.argv[1]), MUTANTS))
