-- How the product owner starts the lifecycle: from an idea (new project) or by
-- taking over the code already in the project's folder (brownfield).
-- NULL: decided by the interview step from the folder's contents.
ALTER TABLE projects ADD COLUMN start_mode text CHECK (start_mode IN ('idea', 'existing'));
