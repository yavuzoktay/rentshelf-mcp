#!/usr/bin/env node
/**
 * Rentshelf MCP server (stdio). Wraps the Rentshelf REST API (/api/v1).
 * Set RENTSHELF_API_KEY to an API key from Rentshelf > Settings > API & MCP access.
 * Tools are listed without a key; calling a tool without one returns an error.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { RentshelfApiError, RentshelfClient } from "./api.js";
import { registerTools } from "./tools.js";

const API_BASE = process.env.RENTSHELF_API_BASE || "https://rentshelf.app/api/v1";

const INSTRUCTIONS = `Tools for a Rentshelf rental shop (Shopify). Data is live; there is no test mode.
Find ids with list_products / list_bookings before calling detail or write tools. Dates are YYYY-MM-DD.
Before create_booking, run get_quote and confirm price, dates and customer with the user. Confirm before cancel_booking or delete_blackout.
If a tool reports a missing scope or inactive API add-on, tell the merchant what to change in Rentshelf → Settings → API.`;

const server = new McpServer({ name: "Rentshelf", version: "0.1.0" }, { instructions: INSTRUCTIONS });

registerTools(server, {
  client: () => {
    const key = process.env.RENTSHELF_API_KEY?.trim();
    if (!key) {
      throw new RentshelfApiError(
        0,
        "missing_api_key",
        "RENTSHELF_API_KEY is not set. Create an API key in Rentshelf → Settings → API & MCP access, then set RENTSHELF_API_KEY in this MCP server's environment. Or use the hosted server at https://mcp.rentshelf.app/mcp.",
      );
    }
    return new RentshelfClient(API_BASE, key);
  },
});

await server.connect(new StdioServerTransport());
