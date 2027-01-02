// The Data server's `instructions`: the DuckDB dialect in one paragraph,
// sent once with the server (initialize and tools/list) instead of repeated
// in every tool description. Dialect mistakes are a knowledge gap, not a
// reasoning gap (research/03-tools.md), so this is the cheapest fix there is.
// No imports: harness-mcp-proxy bundles this file into the agent process.

export const DATA_INSTRUCTIONS =
  "The Data tools run DuckDB SQL on this bot's own database; results appear on the Data tab beside the chat. " +
  "Dialect: double quotes name identifiers (\"Order Date\"), single quotes make strings ('2024-01-01'); identifiers are case-insensitive. " +
  "GROUP BY ALL groups by every non-aggregated column; QUALIFY filters window results; SELECT * EXCLUDE (col) and COLUMNS('re.*') pick columns; PIVOT/UNPIVOT reshape. " +
  "Dates: date_trunc('month', d), time_bucket(INTERVAL '1 week', ts), strftime(d, '%Y-%m'), d::DATE, try_cast(x AS DOUBLE), today(), now(). " +
  "Strings and lists are 1-based (substr, list[1]); sum() of an empty group is NULL; -2^2 is 4; x IN (0, NULL) is NULL when no match. " +
  "Read files directly: read_csv('a.csv'), read_parquet('dir/*.parquet'), read_json_auto('x.ndjson'), read_xlsx('b.xlsx', sheet='S'); " +
  "SUMMARIZE tbl, DESCRIBE tbl and SHOW TABLES describe what is loaded. " +
  "Run data_describe before writing SQL against a table; aggregate or filter in SQL before charting; one statement per call. " +
  "Never guess fields listed as omitted in a bounded result.";

/** The system-prompt section a turn gets when the Data tools are mounted,
 * beside the browser's: how the tools work together. The dialect lives in
 * DATA_INSTRUCTIONS, and neither repeats the other. */
export const BUILT_IN_DATA_SYSTEM_PROMPT =
  " You have Data tools on your own DuckDB database: data_load brings in files, folders, URLs, databases and Google Sheets, data_describe shows tables and saved results, data_sql runs SQL and keeps its result, data_show presents a table or chart in Data with a link here, data_export writes csv, parquet, xlsx, png or svg. Use them for tables and charts, not computer/UI automation or dashboard code; after cleaning data with Python, load its output and call data_show. To change a saved result, read it with data_describe and pass its id with the new sql to data_show: its chart settings stay. The latest result is not necessarily the one the person means: use a supplied id or clarify. Inspect unfamiliar tables before writing SQL, and aggregate or filter before charting (at most 10,000 marks).";
