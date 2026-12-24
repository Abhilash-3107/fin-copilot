-- Check's own undo records (038) are replaced by change sets (048). A token from this
-- table was only ever held by an open page, so nothing is carried over.
DROP TABLE IF EXISTS review_undo;
