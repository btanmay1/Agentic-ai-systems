FROM python:3.12-slim
WORKDIR /app
COPY requirements.txt .
# Behind a proxy with its own certificate: docker build --secret id=build_ca,src=ca.pem
RUN --mount=type=secret,id=build_ca if [ -f /run/secrets/build_ca ]; then export PIP_CERT=/run/secrets/build_ca; fi; \
    pip install --no-cache-dir -r requirements.txt && python -m compileall -q /usr/local/lib/python3.12/site-packages
COPY agent_runtime ./agent_runtime
RUN python -m compileall -q agent_runtime
ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1
USER 10001:10001
EXPOSE 8000
CMD ["uvicorn", "agent_runtime.app:create_app", "--factory", "--host", "0.0.0.0", "--port", "8000", "--no-access-log"]
