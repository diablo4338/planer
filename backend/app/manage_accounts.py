import argparse
import os

from sqlalchemy import create_engine, select
from sqlalchemy.exc import DBAPIError, SQLAlchemyError
from sqlalchemy.orm import Session

from app.auth_models import AllowedAccount
from app.auth_service import add_account, cleanup, revoke_account
from app.database import database_url


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Manage authorized Family Plan accounts."
    )
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser(
        "add", help="Allow or re-enable an email without changing its identity binding."
    ).add_argument("email")
    sub.add_parser(
        "revoke", help="Disable an account and invalidate its sessions."
    ).add_argument("email")
    sub.add_parser(
        "list", help="Show allowed-account status and whether an identity is bound."
    )
    sub.add_parser("cleanup", help="Remove expired sessions and OAuth states.")
    args = parser.parse_args()
    try:
        timeout = int(os.getenv("OPERATOR_DB_TIMEOUT_SECONDS", "10"))
        if not 1 <= timeout <= 60:
            raise ValueError
    except ValueError:
        parser.exit(2, "Set OPERATOR_DB_TIMEOUT_SECONDS to an integer from 1 to 60.\n")
    try:
        url = database_url()
    except KeyError:
        parser.exit(2, "Set the database connection environment variables.\n")
    engine = create_engine(
        url,
        hide_parameters=True,
        connect_args={
            "connect_timeout": 3,
            "options": f"-c timezone=UTC -c transaction_timeout={timeout * 1000}",
        },
    )
    removed = None
    try:
        with Session(engine) as session, session.begin():
            if args.command == "add":
                add_account(session, args.email)
            elif args.command == "revoke":
                if not revoke_account(session, args.email):
                    parser.exit(1, "No such allowed account.\n")
            elif args.command == "list":
                for account in session.scalars(
                    select(AllowedAccount).order_by(AllowedAccount.email)
                ):
                    status = "enabled" if account.enabled else "revoked"
                    binding = "bound" if account.bound_google_sub else "unbound"
                    print(account.email, status, binding)
            else:
                removed = cleanup(session)
        if removed is not None:
            sessions, states = removed
            print(
                f"Expired sessions removed: {sessions}; OAuth states removed: {states}"
            )
    except SQLAlchemyError as exc:
        sqlstate = (
            getattr(exc.orig, "sqlstate", None) if isinstance(exc, DBAPIError) else None
        )
        if sqlstate in {"25P04", "55P03", "57014"}:
            parser.exit(
                1, "Database timeout. Retry after the blocking transaction ends.\n"
            )
        parser.exit(
            1,
            "Database operation failed. Check availability, credentials, "
            "and migrations.\n",
        )
    except ValueError:
        parser.exit(2, "Enter a valid email address.\n")
    finally:
        engine.dispose()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
