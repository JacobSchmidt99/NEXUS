insert into memory_notes (id, user_id, body, kind, project, tags, source)
select p.id, p.user_id, p.body, p.kind, p.project, p.tags, p.source
from memory_proposals p
where p.status = 'pending'
  and not exists (select 1 from memory_notes n where n.id = p.id);

update memory_proposals set status = 'saved' where status = 'pending';
