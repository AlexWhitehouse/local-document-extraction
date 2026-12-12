# Document Extraction

Extract structured data from PDFs and images with reusable templates. Upload documents and review results in the browser, export to Excel, or automate extraction through the Workspace API. Each Workspace uses its configured model gateway for document processing.

## Install

Run the installer on macOS arm64 or glibc Linux x64 or arm64. See [supported systems and prerequisites](docs/setup.md#supported-systems).

```bash
curl -fsSL https://github.com/AlexWhitehouse/local-document-extraction/releases/latest/download/install.sh | bash
```

Press Enter to accept the [setup defaults](docs/setup.md#first-time-setup-questions). Open [http://127.0.0.1:8787](http://127.0.0.1:8787) or your configured browser URL. The installer prints the launcher path for later starts and stops. [Launcher commands](docs/setup.md#everyday-commands)

## Your first extraction

[Create and verify your account](mkdocs/docs/getting-started/index.md#create-your-account), then [connect a model and upload an example invoice](mkdocs/docs/getting-started/first-extraction.md). For programmatic submission and results, follow the [Workspace API quickstart](mkdocs/docs/api/overview.md#quickstart-document-to-structured-data).

## Documentation

| Task | Guide |
| --- | --- |
| Update, back up, restore, or troubleshoot | [Setup and maintenance](docs/setup.md) |
| Configure sign-in, email, upload limits, or original retention | [Configuration](docs/configuration.md) |
| Split a PDF, classify by tags, or review held work | [Document extraction](mkdocs/docs/usage/document-extraction.md) |
| Compare models or templates | [Evaluations](docs/evaluations.md) |
| Review focused draft edits | [Template assistant](docs/template-assistant.md) |
| Connect an MCP client | [Connected apps](docs/mcp.md) |
| Integrate over HTTP | [Workspace API specification](mkdocs/docs/api/overview.md) |
| Develop from source | [Contributing](CONTRIBUTING.md) |

[Releases](https://github.com/AlexWhitehouse/local-document-extraction/releases) · [MIT License](LICENSE) · [Report a security issue](SECURITY.md)
