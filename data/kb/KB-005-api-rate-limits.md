# KB-005 API rate limits

## Limits by plan
- Starter: no API access.
- Growth: 60 requests per minute.
- Enterprise: 600 requests per minute; higher limits on request.

## HTTP 429 responses
A 429 means the limit was exceeded. The response includes a Retry-After header. Clients should back off and retry after that many seconds. Growth customers who need more should be offered an upgrade to Enterprise; support cannot raise limits on Growth.
