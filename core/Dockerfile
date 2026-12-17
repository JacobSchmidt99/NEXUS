FROM python:3.12-slim
WORKDIR /app
COPY core/requirements.txt core/mcp_requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt \
    && python -m venv /opt/nexus-mcp \
    && /opt/nexus-mcp/bin/pip install --no-cache-dir -r mcp_requirements.txt \
    && useradd -u 10001 -m nexus \
    && mkdir -p /var/lib/nexus \
    && chown nexus:nexus /var/lib/nexus
COPY core/*.py ./
COPY migrations ./migrations
USER nexus
EXPOSE 8000
CMD ["uvicorn", "app:app", "--host", "0.0.0.0", "--port", "8000", "--no-access-log"]
