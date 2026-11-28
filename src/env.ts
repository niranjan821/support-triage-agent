// Load .env without printing anything: the MCP server talks over stdout,
// so a stray log line would corrupt the protocol.
import dotenv from "dotenv";
dotenv.config({ quiet: true });
