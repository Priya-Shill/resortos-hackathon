# PostgreSQL migrations

Migration files are numbered and applied once, in order, to existing databases.
The file `../schema.sql` is the current schema snapshot for new database setup;
do not apply a migration to a database whose schema snapshot already includes
that change.

`002_reservation_party_size.sql` adds `reservations.party_size`. Existing rows
receive the default value `1`, and future inserts default to one guest. The
constraint rejects zero or negative party sizes. When calculating event
availability, subtract the sum of `party_size` for occupying reservations
(currently those with `status = 'confirmed'`), rather than counting reservation
rows. Cancelled reservations do not occupy capacity.

`004_operator_campaign_workflow.sql` adds an optional Argon2 password hash for
operator login and a campaign description. Existing operators cannot log in
until provisioned with a password using the local-only provisioning script.
