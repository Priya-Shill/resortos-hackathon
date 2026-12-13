BEGIN;

INSERT INTO resort_settings (setting_id, resort_timezone)
VALUES (1, 'Asia/Kolkata')
ON CONFLICT (setting_id) DO NOTHING;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM resort_settings
     WHERE setting_id = 1
       AND resort_timezone = 'Asia/Kolkata'
  ) THEN
    RAISE EXCEPTION
      'resort_settings row 1 has a conflicting timezone; refusing to overwrite it';
  END IF;
  END;
$$;

COMMIT;
