# Snippy

- When changing the PostgreSQL schema, start `node app.js` against a populated database from the previous schema without running setup first. Exercise the feature that depends on the migration, then restart and check that the data and stored version are unchanged.
- When changing file identity, storage or sharing, open a private snippet in two tabs. Add a file and create an unlisted link in one, then save an edit from the older tab. Check that the link still serves the intended bytes when signed out and that the public listing still excludes the snippet.
- When changing file links or filename lookup, open the editor and public file list before uploading a second file with the same name. Links in both open pages must still serve the original bytes. The public view and owner preview must agree on the filename-only URL.
- When changing how text files are served, open non-ASCII text and a file with a null code field in a browser. The first must preserve the saved characters and the second must display an empty file.
- When changing how versions are saved or sorted, open History and select each revision written by one save. Check both sides of the diff. Several revisions can have the same timestamp.
