-- What each of a gateway's models did in the last Testar: {"name": {"ok": bool, "note": text|null}}.
-- A model that failed shows as unavailable in the model lists.
ALTER TABLE model_provider ADD COLUMN model_checks jsonb;
