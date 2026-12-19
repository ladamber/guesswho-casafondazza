# Guess Who: casa Fondazza edition

Gioco "Indovina chi" in HTML, CSS e JavaScript. Tutti i file stanno nella stessa cartella (nessuna sottocartella).

- **Da solo**: si gioca contro il computer.
- **In due**: online, ognuno dal proprio dispositivo. Uno crea la partita e manda il codice (o il link) all'altro.

Provarlo sul computer: aprire `index.html` con un doppio clic.

## File
- `index.html`: pagina del gioco
- `style.css`: grafica
- `data.js`: personaggi, domande e risposte (1 = sì, 0 = no)
- `game.js`: logica del gioco (in cima la difficoltà del computer: `AI_RANDOMNESS`, `AI_EARLY_GUESS`)
- `mqtt.min.js`: libreria per la partita online (licenza MIT, vedi `MQTT-LICENSE.md`)
- `01.webp` … `28.webp`: le tessere
- `morandi.jpg`: la foto che compare quando si indovina
- `ugo.jpg`: la foto che compare quando si sbaglia

## Come funziona la partita online
I due dispositivi si scambiano i messaggi tramite server pubblici gratuiti (broker MQTT). Il personaggio segreto resta sul dispositivo di chi lo ha scelto: all'avversario arrivano solo domande, risposte e ipotesi.
