"""Seed one synthetic session in the disposable Caddy smoke project."""
import os

from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from app.auth_service import issue_session
from app.database import database_url
from app.google_oidc import GoogleIdentity

assert os.environ["POSTGRES_DB"] == "family_plan_stage2_test"
assert os.environ["GOOGLE_CLIENT_ID"] == "stage2-fixture-client"
db = sessionmaker(create_engine(database_url(), hide_parameters=True))
identity = GoogleIdentity("proxy-fixture", "proxy@example.test", "Proxy Fixture")
print(issue_session(db, identity, None, 180))
