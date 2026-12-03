# Service ML (FastAPI, prédiction de volatilité). Réseau privé uniquement, jamais exposé.
# Contexte de build : racine du dépôt (cf. deploy/docker-compose.yml).
FROM python:3.12-slim
WORKDIR /srv
COPY ml/requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY ml/app ./app
RUN useradd -u 1000 -m ml && mkdir /models && chown ml /models
USER ml
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000"]
