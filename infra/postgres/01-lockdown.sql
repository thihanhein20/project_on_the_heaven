-- By default every role may connect to every database.
-- App users should only reach their own database, so remove that default here.
-- (The control panel revokes it on each database it creates, too.)
REVOKE ALL ON DATABASE postgres FROM PUBLIC;
REVOKE ALL ON DATABASE template1 FROM PUBLIC;
REVOKE ALL ON DATABASE heaven FROM PUBLIC;
