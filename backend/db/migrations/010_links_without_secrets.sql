-- Links saved before secrets were taken out of them (app/security/links.py): drop everything after the path.
UPDATE pages
SET url = regexp_replace(url, '[?#].*$', '')
WHERE url ~* '[?&#]([a-z0-9_.-]*(token|secret|signature|password|credential|api_?key|session|auth)[a-z0-9_.-]*|key|sk|sig|sid|pwd|pass|jwt|otp|code|ticket|invite|rlkey)=';
