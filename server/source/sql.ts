export const delegatedInputSql = (item: string) =>
  `lower(replace(json_extract(${item},'$.type'),'_',''))='functioncalloutput'
   AND json_extract(${item},'$.namespace')='codex_app'
   AND json_extract(${item},'$.name') IN ('create_thread','send_message_to_thread')
   AND json_type(${item},'$.output')='text'`;
export const displayItemSql = (item: string) =>
  `CASE WHEN ${delegatedInputSql(item)} THEN ${item}
   ELSE json_remove(${item},'$.aggregatedOutput','$.aggregated_output','$.output','$.result','$.stdout','$.stderr','$.results','$.encrypted_content') END`;

export const activityItemSql = (item: string) =>
  `CASE
   WHEN ${delegatedInputSql(item)} THEN ${item}
   WHEN lower(replace(json_extract(${item},'$.type'),'_',''))='reasoning'
     THEN json_object('type','reasoning','summary',coalesce(json_extract(${item},'$.summary'),
       json_extract(${item},'$.summary_text'),json_extract(${item},'$.content')))
   ELSE json_object('type',json_extract(${item},'$.type'),'status',json_extract(${item},'$.status'),
     'exitCode',coalesce(json_extract(${item},'$.exitCode'),json_extract(${item},'$.exit_code')),
     'path',CASE WHEN lower(replace(json_extract(${item},'$.type'),'_',''))='imageview'
       THEN json_extract(${item},'$.path') END)
   END`;
