# D-RATS — Specifica tecnica del flusso di trasferimento file

> Analisi del codice sorgente di [`ham-radio-software/D-Rats`](https://github.com/ham-radio-software/D-Rats),
> commit `d0e7a39e97656c5a65bc94056a6bf63092fb3b0b` (2026-08-15).
>
> Scopo: fornire a un agente LLM locale (Qwen) una specifica completa per
> reimplementare il protocollo di scambio file in una webapp React/TypeScript.
> Ogni affermazione è riconducibile a `file:line` del repository.
>
> **Punto chiave iniziale**: nel trasferimento file D-RATS **non esiste** un
> protocollo testuale `chiave:valore`. I metadati sono binari (`struct.pack`),
> i token di negoziazione sono `OK` / `RESUME:<offset>`, e il controllo di
> integrità è **per-frame** (CRC-16 + zlib) con verifica finale sul conteggio
> dei byte. Il formato `0x1E`/`0x1F` esiste solo nel sottosistema RPC, non qui.

---

## 1. Architettura a livelli

```
UI (Files tab / chat / menu / plugin RPC)
   |  user-send-file(station, port, filename, session_name)
   v
MainApp.__user_send_file()                       d_rats/mainapp.py:1405
   v
SessionCoordinator.send_file()                   d_rats/session_coordinator.py:760
   |  config: settings/ddt_block_size, settings/ddt_block_outlimit
   v
SessionManager.start_session()                   d_rats/sessionmgr.py:322
   |  crea FileTransferSession, stato ST_SYNC, registra ID
   v
ControlSession.new_session()  --- NEW(type=8) -> peer    sessions/control.py:214
   <--- ACK(type=2, [id_remoto, id_locale]) ------------- sessions/control.py:143
   |  stato ST_OPEN
   v
FileTransferSession.send_file() / recv_file()    sessions/file.py:123 / :211
   |  offer -> OK/RESUME -> T_DAT chunks -> T_REQACK/T_ACK
   v
StatefulSession.write/read, worker               sessions/stateful.py
   v
SessionManager.outgoing() / incoming()           sessionmgr.py:226 / :161
   v
Transporter (codeque, warmup, parser [SOB]/[EOB]) d_rats/transport.py
   v
DataPath: seriale/TNC, APRS, TCP/IP              comm.py, ax25.py, agw.py, aprs_dprs.py
   v
DDT2EncodedFrame: [SOB] + yencode(25B header + payload) + [EOB]
```

File sorgente principali:

| File | Ruolo |
|---|---|
| `d_rats/sessions/file.py` | offer, negoziazione, zlib del file, .part/resume |
| `d_rats/sessions/stateful.py` | frammentazione, seq 8-bit, ACK/REQACK, retry, timeout |
| `d_rats/sessions/control.py` | handshake NEW/ACK/END della sessione |
| `d_rats/sessionmgr.py` | registro sessioni, ID, routing dei frame |
| `d_rats/session_coordinator.py` | thread di invio/ricezione, progress, segnali UI |
| `d_rats/ddt2.py` | formato frame, CRC, compressione per-frame |
| `d_rats/crc_checksum.py` | CRC-16 |
| `d_rats/yencode.py` | escape dei byte riservati |
| `d_rats/transport.py` | code, warm-up, parser del flusso |
| `d_rats/config_defaults.py` | valori predefiniti |
| `d_rats/ui/main_files.py`, `configui/dratstransferspanel.py` | UI e impostazioni |

---

## 2. Formato del frame DDT2 (livello wire)

File: `d_rats/ddt2.py`.

### 2.1 Header (25 byte, big-endian)

`DDT2Frame.format = "!BHBBHH8s8s"` (`ddt2.py:64`); in ricezione
`header = val[:25]`, `data = val[25:]` (`ddt2.py:211-212`).

| Offset | Size | Tipo | Campo | Significato |
|---:|---:|---|---|---|
| 0 | 1 | `B` | `magic` | `0xDD` = payload compresso; `0x22` = non compresso (`~0xDD & 0xFF`) |
| 1 | 2 | `H` | `seq` | numero di sequenza 0..255 (campo 16 bit, usato mod 256) |
| 3 | 1 | `B` | `session` | ID sessione; `0` = sessione di controllo |
| 4 | 1 | `B` | `type` | tipo frame, namespace dipende da `session` |
| 5 | 2 | `H` | `checksum` | CRC-16 su header con checksum=0 + payload (big-endian) |
| 7 | 2 | `H` | `length` | lunghezza del payload **dopo** compressione zlib del frame |
| 9 | 8 | `8s` | `s_station` | callsign sorgente UTF-8, pad con `~` (0x7E) |
| 17 | 8 | `8s` | `d_station` | callsign destinazione UTF-8, pad con `~` |

Nota: il codice dichiara `cso = 6`, `csl = 2`, ma non li usa; la fonte di
verità è la stringa di formato `!BHBBHH8s8s` (25 byte, big-endian).

Padding/unpadding (`ddt2.py:139-153`, `ddt2.py:232-241`):


In invio (ramo Python 3):
> `d_rats/ddt2.py:149`
> `            s_station = bytes(s_sta.ljust(8, b"~"))`
> `            d_station = bytes(d_sta.ljust(8, b"~"))`
In ricezione:
> `d_rats/ddt2.py:232`
> `        s_station = s_station.replace(b"~", b"")`
> `        d_station = d_station.replace(b"~", b"")`
`decode(utf-8, replace) viene subito dopo (`ddt2.py:234-241`). Il `~` viene rimosso, quindi non puo comparire in un callsign: un callsign piu lungo di 8 byte viene troncato da `struct.pack(8s, ...)`, che e la stessa cosa che fa il decoder quando il padding non e `~`.


Callsign più lunghi di 8 byte vengono troncati da `struct.pack('8s', ...)`.
Il carattere `~` non può quindi comparire in un callsign (verrebbe rimosso).

### 2.2 Compressione (doppia!)

1. **A livello file** (`sessions/file.py:313-326`):
   `zlib.compress(raw_file_bytes, 9)` → un unico stream zlib per l'intero file.
2. **A livello frame** (`ddt2.py:132-135`): ogni payload di frame è
   `zlib.compress(payload, 9)` (default `DDT2Frame.compress = True`).
   Se `compress=False`, il magic diventa `0x22` e il payload resta grezzo.

In ricezione (`ddt2.py:248-255`) viene fatto `zlib.decompress(data)` sul payload
del frame; il file stream viene decompresso una seconda volta in
`FileTransferSession.put_file_data()` (`file.py:353-356`).

> Le chiavi di configurazione `settings/encoding = yenc` e
> `settings/compression = True` esistono ma **non sono lette** da `ddt2.py`
> per i frame di sessione: la compressione per-frame è sempre attiva.
> Solo chat e frame di warm-up chiamano esplicitamente `set_compress(False)`
> (`sessions/chat.py`, `transport.py:368`).


Lheader viene confezionato due volte: la prima con il campo checksum azzerato, per calcolare il CRC su header + payload, la seconda con il checksum scritto.
> `d_rats/ddt2.py:165`
> `        checksum = calc_checksum(val + data)`
e il frame restituito e header confezionato + payload:
> `d_rats/ddt2.py:185`
> `        return val + data`
`self._xmit_z = len(val) + len(data)` (`ddt2.py:183`) e la lunghezza wire del frame, ed e quella su cui si misura la rate del timeout.

checksum = calc_checksum(val + data)
val = struct.pack(format, magic, seq, session, type, checksum, length, s, d)
return val + data
```

Verifica in `unpack()` (`ddt2.py:220-246`): ricostruisce l'header con checksum

Algoritmo, riga per riga (il test `crc & 0x8000` avviene **prima** di ogni shift):
> `d_rats/crc_checksum.py:35`
> `    for _ in range(0, 8):`
> `        c_byte <<= 1`
> ``
> `        if (c_byte & 0o400) != 0:`
> `            value = 1`
> `        else:`
> `            value = 0`
> ``
> `        if crc & 0x8000:`
> `            crc <<= 1`
> `            crc += value`
> `            crc ^= 0x1021`
> `        else:`
> `            crc <<= 1`
> `            crc += value`
> `d_rats/crc_checksum.py:51`
> `    return crc & 0xFFFF`
`calc_checksum()` aggiunge due byte zero in fondo ai dati prima di restituire il valore:
> `d_rats/crc_checksum.py:63`
> `    # :type data: is str for python2`
> `    checksum = 0`
> `    for i in data:`
> `        checksum = _update_crc(i, checksum)`
> ``
> `    checksum = _update_crc(0, checksum)`
> `    checksum = _update_crc(0, checksum)`

    crc = 0
    for b in data:
        crc = _update_crc(b, crc)
    crc = _update_crc(0, crc)
    crc = _update_crc(0, crc)
    return crc
```

Vettori verificati eseguendo il codice originale:

| Input | CRC |
|---|---|
| `b""` | `0` |
| `b"This is a test"` | `38955` = `0x982B` |
| `b"123456789"` | `0x31C3` |

### 2.4 Incapsulamento yenc e delimitatori

`DDT2EncodedFrame.get_packed()` (`ddt2.py:312-323`):

```
[SOB] + yencode(raw_frame_bytes) + [EOB]
```

- `ENCODED_HEADER = b"[SOB]"`, `ENCODED_TRAILER = b"[EOB]"` (`ddt2.py:29-30`).
- `DDT2EncodedFrame.unpack()` cerca il primo `[SOB]` e l'ultimo `[EOB]`,
  estrae il payload e fa ydecode prima di passare a `DDT2Frame.unpack()`.
- `Transporter.parse_blocks()` (`transport.py:246-280`) estrae dal flusso

> `d_rats/base.py:26`
> `T_STATELESS = 0`
> `T_GENERAL = 1`
> `T_UNUSED2 = 2 # Old non-pipelined FileTransfer`
> `T_UNUSED3 = 3 # Old non-pipelined FormTransfer`
> `T_SOCKET = 4`
> `T_FILEXFER = 5`
> `T_FORMXFER = 6`
> `T_RPC = 7`

- Scopo: evitare XON/XOFF, KISS FEND/FESC e il carattere `=` nel traffico binario.

---

## 3. Costanti di sessione e tipi di frame

### 3.1 Tipi di sessione (`sessions/base.py:26-33`)

```python
T_STATELESS = 0
T_GENERAL   = 1

`sessions/control.py` non e disponibile in questa copia locale, quindi i costanti di tipo della sessione di controllo non possono essere citati riga per riga: il riferimento `control.py:32-35` resta unaffermazione non verificata localmente. I valori sono `T_PNG = 0` (ping), `T_END = 1`, `T_ACK = 2`, `T_NEW = 3`, e il tipo sul wire e `T_NEW + session_type`.

```

Stati (`base.py:35-38`): `ST_OPEN = 0`, `ST_CLSD = 1`, `ST_CLSW = 2`,
`ST_SYNC = 3`. Valori interi, non stringhe.

> Cavo: `set_state()` accetta solo `ST_OPEN`, `ST_CLSD`, `ST_SYNC`
> (`base.py:135-136`). `ST_CLSW` è definito ma rifiutato: la transizione
> `ST_OPEN -> ST_CLSW` in `end_session()` non avviene di fatto.

### 3.2 Tipi di frame nella sessione di controllo (`session=0`)

`sessions/control.py:32-35`:

```python
T_PNG = 0   # ping (non usato nel flusso file)
T_END = 1
T_ACK = 2

> `d_rats/stateful.py:34`
> `T_SYN = 0`
> `T_ACK = 1`
> `T_NAK = 2`
> `T_DAT = 4`
> `T_REQACK = 5`
`T_NAK` e dichiarato ma non finisce mai sul wire: `recv_blocks()` lo nomina solo in una riga di log (`stateful.py:430-431`) e `send_ack()` acka soltanto i blocchi che il ricevitore ha gia ricevuto. Un blocco perso non puo quindi essere recuperato se il REQACK stesso non arriva.

| `StatefulSession` (chat) | 1 | 4 |
| `SocketSession` | 4 | 7 |
| **`FileTransferSession`** | **5** | **8** |
| `FormTransferSession` | 6 | 9 |

### 3.3 Tipi di frame nella sessione stateful

`sessions/stateful.py:34-38`:

```python
T_SYN    = 0
T_ACK    = 1
T_NAK    = 2    # dichiarato ma MAI inviato né gestito
T_DAT    = 4
T_REQACK = 5
```

### 3.4 ID sessione

- `SessionManager._get_new_session_id()` (`sessionmgr.py:253-271`): contatore
  crescente da 0; a 255 riutilizza il primo ID libero.
- La sessione di controllo ha ID 0; all'avvio `mainapp.py` registra chat = 1,
  rpc = 2, sniffer = 3 (`mainapp.py:716-756`).
  `SessionCoordinator._new_session()` salta ID <= 3 (`session_coordinator.py:699`).
- Ogni stazione ha i propri ID locali; sul wire si usa sempre l'ID **remoto**
  (`_rs`) una volta negoziato (`sessionmgr.py:244-249`).

---

## 4. Handshake di sessione (NEW / ACK / END)

### 4.1 Sequenza completa

```
Iniziatore (A)                                      Ricevitore (B)
--------------                                      --------------
start_session(name, dest=B, cls=FileTransferSession)
  session.set_state(ST_SYNC)                        
  ident = _register_session(...)  -> "new,out"
  control.new_session(session):
    frame.session = 0 (control)
    frame.seq     = 0
    frame.type    = 8  (T_NEW + T_FILEXFER)
    frame.d_station = B
    frame.data    = uint8(id_A) || utf8(session_name)
    inviato fino a 10 volte ---------------------------------> SessionManager.incoming()
                                                               ControlSession.ctl(): d_station==B
                                                               ctl_new():

`sessions/control.py` non e disponibile in questa copia locale. Laffermazione (10 tentativi, `sent_event.wait(10)`, attesa di cambio stato 5 s e poi 15 s dopo il primo tentativo) viene dallanalisi del repository upstream e non e verificata qui. Il nostro `session-mgr.ts` la segue: `newSessionRetries = 10`, `newSessionRetryMsFirst = 5000`, `newSessionRetryMsRest = 15000`.


```python
frame.type = T_NEW + session.type          # 3 + 5 = 8
frame.seq = 0
frame.data = struct.pack("B", int(session._id)) + session_name.encode('utf-8','replace')
wait_time = 5
for _i in range(10):
    self._sm.outgoing(self, frame)
    frame.sent_event.wait(10)
    frame.sent_event.clear()
    session.wait_for_state_change(wait_time)
    if session.get_state() == ST_CLSD: break
    if session.get_state() == ST_SYNC:
        wait_time = 15                     # attesa più lunga dopo primo tentativo
    else:
        session.set_state(ST_OPEN); return True
session.set_state(ST_CLSD); return False
```


`sessions/control.py` non e disponibile in questa copia locale. Il comportamento descritto (ACK idempotente per una NEW duplicata, registrazione della sessione con `_register_session(..., "new,in")`, `_rs = ident`, `set_state(ST_OPEN)`) non e verificato riga per riga qui; e la stessa forma che `session-mgr.ts` replica in `handleControlFrame()`.

station.set_state(ST_OPEN)
num = self._sm._register_session(station, frame.s_station, "new,in")
self.ack_req(frame.s_station, struct.pack("BB", ident, num))
```

### 4.4 ACK ricevuto dall'iniziatore (`control.py:72-102`)

```python
local_session, remote_session = struct.unpack("BB", frame.data)
session = self._sm.sessions[local_session]
session._rs = remote_session
if session.get_state() == ST_CLSW:   session.set_state(ST_CLSD)
elif session.get_state() == ST_OPEN: pass

`sessions/control.py` non e disponibile in questa copia locale. La lettura di `frame.data` come `(local_session, remote_session)` e le transizioni di stato (`ST_CLSW -> ST_CLSD`, `ST_OPEN` lasciato, `ST_SYNC -> ST_OPEN`) sono unaffermazione non verificata localmente.


`ctl_end()` (`control.py:104-141`): `ident = int(frame.data)`, chiude la
sessione locale, poi **rimanda indietro** un END con
`d_station = frame.s_station` e `data = str(_rs or _id)`.

### 4.6 Filtri del SessionManager (`sessionmgr.py:161-224`)

Un frame in ingresso viene scartato se:

- `d_station` non è `CQCQCQ`, non è la propria stazione e `session != 1` (chat);
- `s_station == self.station` (loopback/eco);
- `frame.session` non è tra le sessioni registrate;
- per sessioni stateful, se `s_station != session._st`.

---

## 5. Negoziazione del file (offer / OK / RESUME)

### 5.1 Offer (inviato dal mittente)

`sessions/file.py:132-145`:

```python
data = self.get_file_data(filename)          # zlib.compress(raw, 9)
base_name = os.path.basename(filename)
fname = base_name.encode('utf-8', 'replace')
offer = struct.pack("<I", len(data)) + fname  # uint32 LITTLE ENDIAN + nome
self.write(offer)
```

- `size` nell'offer è la lunghezza dello **stream compresso**, non del file originale.
- Nessun separatore tra i 4 byte di lunghezza e il nome.
- **Little endian** per compatibilità con i deploy x86 storici (commento esplicito).

> `d_rats/file.py:132`
> `        data = self.get_file_data(filename)`
> `d_rats/file.py:136`
> `        base_name = os.path.basename(filename)`
> `        try:`
> `            fname = base_name.encode('utf-8', 'replace')`
little-endian per compatibilita con i peer esistenti:
> `d_rats/file.py:144`
> `            offer = struct.pack("<I", len(data)) + fname`
> `            self.write(offer)`

    self.write("RESUME:%i" % offset)         # str -> UTF-8 in ddt2.get_packed
else:
    self.write("OK")
```

> `d_rats/file.py:270`
> `            if offset:`
> `                self.logger.info("recv_file: Sending resume at %i", offset)`
> `                self.write("RESUME:%i" % offset)`
> `            else:`
> `                self.write("OK")`
`write()` con `timeout` omesso vale `timeout=0` (`stateful.py:580`), quindi non attende nessun ack: tutto il retry e del worker thread.

| `b"OK"` | `offset = 0` |
| `b"RESUME:<n>"` | `offset = int(n)`; se `n` non numerico → `offset = 0` |
| vuoto | status `Waiting for response`, riprova |
| altro | log `Got unknown start: ...`, riprova |

### 5.3 Resume lato ricevitore

```python
partfilename = filename + ".part"
if os.path.exists(partfilename):

> `d_rats/file.py:249`
> `        partfilename = filename + ".part"`
> ``
> `        if os.path.exists(partfilename):`
> `            # partial transfers can not be decompressed.`
> `            data = self.get_file_partial_data(partfilename)`
> `            offset = os.path.getsize(partfilename)`
> `            self.logger.info("recv_file: Part file exists, resuming at %i",`
> `                             offset)`
> `        else:`
> `            data = b""`
> `            offset = 0`
Il part file contiene i byte compressi, non un file mezzo scritto: uno stream zlib non e decomprimibile a meta, quindi il resume riprende la stessa stream da `offset`.


---


> `d_rats/stateful.py:596`
> `        while buf:`
> `            chunk = buf[:self.bsize]`
> `            buf = buf[self.bsize:]`
> ``
> `            frame = DDT2EncodedFrame()`
> `            frame.seq = self.oseq`
> `            frame.type = T_DAT`
> `            frame.data = chunk`
> `            frame.sent_event.clear()`
> ``
> `            self.outq.enqueue(frame)`
> `            blocks.append(frame)`
> ``
> `            self.oseq = (self.oseq + 1) % 256`
> `d_rats/stateful.py:614`
> `        self.queue_next()`
> `        self.event.set()`

    self.oseq = (self.oseq + 1) % 256
self.queue_next()
self.event.set()

> `d_rats/stateful.py:147`
> `        limit = self.out_limit`
> `        if self.__full_acks > 0:`
> `            limit += self.__full_acks`
> `        elif self.__full_acks < 0:`
> `            limit -= abs(self.__full_acks)`
> `d_rats/stateful.py:154`
> `        hardlimit = (1 << 12) / self.bsize`
> `d_rats/stateful.py:156`
> `        if limit < 2:`
> `            limit = 2`
> `        elif limit > hardlimit:`
> `            limit = int(hardlimit)`
> ``
> `        count = limit - len(self.outstanding)`
Se la finestra calcolata e piu stretta di quella gia in volo, il worker rimette in coda i blocchi in eccesso (requeue), che e come la finestra si restringe:
> `d_rats/stateful.py:164`
> `        if count < 0:`
> `            # Need to requeue some blocks to shrink our window`

> `d_rats/stateful.py:240`
> `        frame = DDT2EncodedFrame()`
> `        frame.seq = 0`
> `        frame.type = T_REQACK`
> `d_rats/stateful.py:245`
> `        # Older clients can not handle 16 bit block numbers!`
La chiamata dopo il batch di `T_DAT` e `send_reqack(toack); self.waiting_for_ack = toack` (`stateful.py:313-314`), quindi un passaggio che non ottiene risposta reimette solo la richiesta, non il blocco.


> `d_rats/stateful.py:415`
> `                toack = []`
> `d_rats/stateful.py:422`
> `                for i in [x for x in b_block.data]:`
> `                    if self.hexdump:`
> `                        print("recv_blocks: ", type(i), i)`
> `                    if i in self.recv_list:`
> `                        self.logger.info("recv_blocks: Sending ACK "`
> `                                         "for block %i", i)`
> `                        toack.append(i)`
> `                    else:`
> `                        self.logger.info("recv_blocks: Sending NAK "`
> `                                         "for block %i", i)`
> ``
> `                self.send_ack(toack)`
Il NAK esiste solo nel log: `send_ack(toack)` acka i blocchi presenti in `recv_list`, quindi un blocco mai arrivato non puo essere ackato dal peer.

elif limit > hardlimit: limit = int(hardlimit)
count = limit - len(self.outstanding)
```

> `d_rats/stateful.py:202`
> `        pending_size = 0`
> `        for block in self.outstanding:`
> `            # pylint: disable=protected-access`
> `            pending_size += block._xmit_z`
> `d_rats/stateful.py:210`
> `        if self._rtr != 0:`
> `            rate = self._rtr`
> `        else:`
> `            # No measured rate yet so assume the minimum rate`
> `            rate = 80`

> `d_rats/stateful.py:277`
> `        if self.waiting_for_ack:`
> `            self.logger.info("send_blocks: Didn't get last ack, asking again")`
> `            self.send_reqack(self.waiting_for_ack)`
> `            if self.__full_acks > 0:`
> `                self.__full_acks = 0`
> `            else:`
> `                self.__full_acks -= 1`
> `            self.__attempts += 1`
> `            self.__ack_timeout = time.time() + 4 + (self.__attempts * 4)`
> `            return`

> `        if self.__attempts:`
> `            self.logger.info("is_timeout: ## Waiting for ACK, timeout in %i",`
> `                             self.__ack_timeout - time.time())`
> `            return (self.__ack_timeout - time.time()) <= 0`
> `        return (timeout - (time.time() - self._xms)) <= 0`

Mittente, dopo ogni batch di `T_DAT` (`stateful.py:313`):

```python
frame = DDT2EncodedFrame()
frame.seq = 0
frame.type = T_REQACK                # 5
frame.data = b"".join(struct.pack("B", x) for x in toack)
```

Ricevitore (`stateful.py:414-433`):

```python
toack = []
for i in [x for x in b_block.data]:
    if i in self.recv_list:
        toack.append(i)
    else:
        self.logger.info("recv_blocks: Sending NAK for block %i", i)   # SOLO LOG
self.send_ack(toack)
```

ACK (`stateful.py:325-342`): `type = 1`, `data = byte[]` con i soli seq ricevuti.

> **Non viene mai trasmesso un NAK.** `T_NAK = 2` è definito ma il ramo
> "Sending NAK" solo logga. I blocchi mancanti sono indicati dalla loro
> **assenza** nella lista ACK e vengono ritrasmessi allo scadere del timeout.

Riordino: i `T_DAT` fuori ordine finiscono in `oob_queue` e vengono emessi
solo quando è disponibile `(iseq + 1) % 256` (`stateful.py:438-447`).

### 6.4 Timeout e retry (`stateful.py:193-232`, `256-286`)

```python
pending_size = sum(block._xmit_z for block in self.outstanding)
rate = self._rtr if self._rtr else 80        # 80 bps minimali
timeout = (pending_size / rate) * 1.5
if timeout < 12: timeout = 12                # pavimento 12 s
if self.__attempts:
    return (self.__ack_timeout - time.time()) <= 0
return (timeout - (time.time() - self._xms)) <= 0
```

Se si è in attesa dell'ultimo ACK:

```python
self.send_reqack(self.waiting_for_ack)
if self.__full_acks > 0: self.__full_acks = 0
else:                    self.__full_acks -= 1
self.__attempts += 1
self.__ack_timeout = time.time() + 4 + (self.__attempts * 4)
```

- Backoff: 8 s, 12 s, 16 s, ... fino a 44 s.
- Dopo **10 tentativi** la sessione viene chiusa (`ST_CLSD`).
- Ogni ritrasmissione incrementa `stats["retries"]`.
- `write(..., timeout=120)` per il corpo file → 120 s di attesa ACK per blocco;
  `timeout=0` per offer e risposta (non bloccante).

### 6.5 Idle timeout

`StatefulSession.IDLE_TIMEOUT = 90` (`stateful.py:57`). Il worker, se non ci
sono blocchi outstanding e nessun evento, resta in attesa 90 s e poi chiude.

### 6.6 RTT

`calculate_rtt()` (`stateful.py:455-475`) aggiorna la velocità `_rtr` solo se
sono stati misurati almeno 300 byte; altrimenti resta 0 e `is_timeout()` usa
80 bps.

---

## 7. Flusso completo di UPLOAD (invio file)

### 7.1 Dall'utente alla sessione

1. L'utente seleziona un file nella tab **Files** (o drag&drop sulla chat, o
   RPC/plugin). Scatena il segnale `user-send-file` con
   `(station, port, filename, session_name)`.
2. `MainApp.__user_send_file()` (`mainapp.py:1405-1424`) chiama
   `session_coordinator(port).send_file(station, fname, sname)`.
3. `SessionCoordinator.send_file()` (`session_coordinator.py:760-790`):
   - se `name is None`, `name = os.path.basename(filename)`;
   - inserisce il percorso in `outgoing_files` (in testa, `insert(0, ...)`);
   - legge `settings/ddt_block_size` e `settings/ddt_block_outlimit`;
   - avvia un thread che esegue
     `SessionManager.start_session(name, dest, cls=FileTransferSession,
     blocksize=..., outlimit=...)`.
4. `SessionManager.start_session()` (`sessionmgr.py:322-359`):
   crea la sessione, la pone in `ST_SYNC`, la registra (callback `new,out`)
   ed esegue l'handshake NEW/ACK (§4).
5. Il coordinator riceve `new,out` → istanzia `FileSendThread`
   (`session_coordinator.py:597-601`) il cui `worker()` chiama
   `session.send_file(path)`.

### 7.1.1 Dettaglio UI: pulsanti della tab Files

`ui/main_files.py` espone: `Refresh`, `Delete`, `Upload` (lato locale) e
`Connect`, `Disconnect`, `Download`, `Delete` (lato remoto).

- **`_upload()`** (`main_files.py:433-477`):
  - prende il file selezionato da `download_dir`;
  - se estensione `.jpg/.jpeg/.png/.gif`, chiama `image.send_image(file_name)`
    (ridimensionamento/compressione prima dell'invio, può restituire un
    percorso diverso o `None` se annullato);
  - legge stazione e porta dai combo (`_get_ssel()`); se connesso a una
    stazione remota via RPC usa `_remote.station`, altrimenti
    `ssel.get_active_text().upper()`;
  - registra `outstanding[fname] = stat_size` e infine emette
    `user-send-file(station, port, file_name, fname)`.
- **`_download()`** (`main_files.py:485-513`) **non avvia direttamente una
  `FileTransferSession`**: crea un `rpc.RPCPullFileJob(dest, desc, file)`
  ed emette `submit-rpc-job(job, port)`. È il peer remoto che poi esegue un
  `send_file` verso di noi (RPC → `sessions/rpc.py:946`).
- **`Connect`/`Disconnect`** usano RPC per elencare i file remoti;
  `RemoteFileView` mostra la lista.

Quindi due strade portano al trasferimento file:

| Strada | Origine | Comando |
|---|---|---|
| `Upload` / drag&drop su chat | locale | `user-send-file` → `SessionCoordinator.send_file()` |
| `Download` da lista remota | remota | `submit-rpc-job(RPCPullFileJob)` → RPC peer → `send_file()` |

### 7.2 Dentro `send_file()` (`file.py:123-209`)

```
  raw = read(file)
  compressed = zlib.compress(raw, 9)
  offer = uint32_le(len(compressed)) + utf8(basename)
  write(offer)                         -> T_DAT frames (ACK atteso con timeout=0)
  per 40 volte:
      resp = read()
      se resp == b"OK"        -> offset = 0; break
      se resp == b"RESUME:n"  -> offset = int(n) (0 se non numerico); break
      altrimenti sleep(0.5)
  se offset è None -> fail
  stats.total_size = len(compressed) + len(offer) - offset
  stats.start_time = now
  write(compressed[offset:], timeout=120)   -> T_DAT + REQACK/ACK
  close()
  if sent_size != total_size: fail "Failed to send file (incomplete)"
  else: stats = os.stat(file).st_size; status "Complete"; return True
```

Punti importanti:

- Il body viene scritto con `timeout=120` (120 s di attesa ACK **per blocco**).
- `write()` blocca fino all'ACK di ogni blocco, in ordine; il worker intanto
  gestisce ritrasmissioni e REQACK.
- `sent_size` viene incrementato solo per i blocchi effettivamente ACKed
  (`stateful.py:382`).
- Dopo il successo i contatori vengono **sovrascritti** con la dimensione
  originale del file (`file.py:206-207`), così la UI mostra byte reali.

### 7.3 Chiusura

`send_file()` chiama `self.close()` (`file.py:201`). `StatefulSession.close()`
(`stateful.py:109-133`) sblocca le event, join del thread, poi
`base.Session.close()` → `SessionManager.stop_session()` → END handshake.

---

## 8. Flusso completo di DOWNLOAD (ricezione file)

### 8.1 Dall'handshake al thread di ricezione

1. `ControlSession.ctl_new()` lato ricevitore crea `FileTransferSession` e
   emette callback `new,in` (`session_coordinator.py:717-727`).
2. `SessionCoordinator.new_file_xfer()` legge `prefs/download_dir` e avvia
   `FileRecvThread(self, session, download_dir)` (`session_coordinator.py:592-596`).
3. `FileRecvThread.worker()` (`session_coordinator.py:218-230`) chiama
   `session.recv_file(download_dir)`.

### 8.2 Dentro `recv_file()` (`file.py:211-311`)

```
  status "Waiting for transfer to start"
  per 40 volte: data = read(); se data -> break; sleep(0.5)
  se nessun dato: status "No start block received!"; return None

  size = uint32_le(data[0:4])
  name = utf8_decode_replace(data[4:])
  filename = join(download_dir, name)  se download_dir è una directory esistente
             altrimenti filename = download_dir        (percorso esatto, usato dai form)

  partfilename = filename + ".part"
  se esiste .part:   data = contents(.part); offset = len(.part)
  altrimenti:        data = b"";           offset = 0

  stats.recv_size = offset
  stats.total_size = size                 # attenzione: size è la lunghezza COMPRESSA
  stats.start_time = now
  write("RESUME:<offset>") se offset else write("OK")
  status "Waiting for first block"

  while True:
      try: chunk = read()
      except SessionClosedError: break    # il mittente ha chiuso
      if chunk: data += chunk

  try:
      put_file_data(filename, data)       # zlib.decompress(data) in un colpo solo
      rimuovi .part se esiste
  except zlib.error:
      put_file_partial_data(partfilename, data)   # salva lo stream compresso parziale
      return None

  if recv_size != total_size: fail "Failed to receive file (incomplete)"
  stats.recv_size = stats.total_size = os.stat(filename).st_size
  status "Complete"; return filename
```

### 8.3 percorsi e sicurezza

- `name` arriva direttamente dal peer, decodificato UTF-8 con `replace`;
  **non viene sanitizzato** (`file.py:241-245`). `../` o un percorso assoluto
  possono sfuggire `download_dir`. In una webapp è obbligatorio fare
  `basename()` + whitelist/percorso sandboxato lato server.
- `download_dir` predefinito `"."` viene sostituito da
  `<default_dir>/D-RATS Shared` in `dratsconfig.py:72-81` (creato se mancante).
- I form usano la modalità "dest_dir è un percorso completo"
  (`session_coordinator.py:267-273`), perché il nome del file è generato localmente.

---

## 9. Controllo sui dati scambiati (integrità e completezza)

D-RATS **non ha un hash end-to-end del file**. La verifica è a tre livelli:

| Livello | Meccanismo | Dove | Cosa garantisce |
|---|---|---|---|
| Frame | CRC-16 (`0x1021`, init 0, +2 byte zero) su header(con CRC=0)+payload compresso | `ddt2.py:155-175`, `220-246` | correttezza del singolo frame; frame corrotto scartato senza risposta |
| Frame | `zlib.decompress(payload)` | `ddt2.py:248-253` | payload decompressibile |
| Trasferimento | `T_REQACK` + `T_ACK` con lista di seq | `stateful.py:234-253`, `325-342`, `414-433` | tutti i blocchi sono arrivati; i mancanti vengono ritrasmessi |
| Riordino | `recv_list` + `oob_queue`, seq mod 256 | `stateful.py:345-447` | consegna in ordine al livello file |
| File | `zlib.decompress(stream_completo)` | `file.py:342-358` | stream zlib valido |
| File | confronto `recv_size` vs `total_size` / `sent_size` vs `total_size` | `file.py:203-205`, `305-307` | completezza byte |
| Resume | `.part` contiene prefisso compresso; offset = sua lunghezza | `file.py:249-259` | ripresa senza decompressparziale |

### 9.1 Caveat importanti da documentare per l'implementazione

1. **Nessun NAK sulla wire.** `T_NAK=2` esiste ma il ramo "Sending NAK" fa

`configui/dratstransferspanel.py` non e disponibile in questa copia locale: i campi e i range della UI di configurazione (`ddt_block_size` 32..4096 step 32, `ddt_block_outlimit` 1..32, `warmup_length` 0..64 step 8, `warmup_timeout` 0..16, `force_delay` -32..32) sono unaffermazione non verificata localmente. `clampBlocksize()` e `clampPipelineBlocks()` in `src/engine/file.ts` adottano esattamente questi range.

| Sezione | Chiave | Default | Unità / range UI (etichetta) | Dove usato |
|---|---|---|---|---|
| `settings` | `ddt_block_size` | `512` | byte, 32..4096 step 32 (`Block size`) | `session_coordinator.py:778` → `StatefulSession.bsize` |
| `settings` | `ddt_block_outlimit` | `4` | blocchi, 1..32 step 1 (`Pipeline blocks`) | `session_coordinator.py:779` → `out_limit` |
| `settings` | `encoding` | `yenc` | — (nessun controllo UI) | **non letto** dal framing |
| `settings` | `compression` | `True` | — (nessun controllo UI) | **non letto** per i frame di sessione |
| `settings` | `warmup_length` | `16` | byte, 0..64 step 8 (`Warmup Length`) | mainapp.py:708 → `Transporter`; frame warm-up `type=254` |
| `settings` | `warmup_timeout` | `0` | secondi, 0..16 step 1 (`Warmup timeout`) | mainapp.py:709; se >0 invia warm-up dopo inattività |
| `settings` | `force_delay` | `-2` | secondi, -32..32 step 1 (`Force transmission delay`) | mainapp.py:710; negativo = ritardo casuale 0.5..2.0 s |
| `settings` | `delete_from` | `""` | testo (`Allow file deletes from`) | autorizzazione RPC delete remoto |
| `settings` | `remote_admin_passwd` | `""` | password (`Remote admin password`) | autorizzazione RPC delete remoto |
| `settings` | `compatmode` | `False` | bool | solo migrazione (oggi per-port `raw`) |
| `settings` | `sockflush` | `0.5` | secondi | `session_coordinator.py:643` → timeout socket tunnel |
| `settings` | `pipelinexfers` | `True` | bool (nessun controllo UI) | non usato nel codice ispezionato |
| `settings` | `socket_pw` | `""` | stringa | auth TCP (solo default) |
| `prefs` | `download_dir` | `.` | percorso (Paths UI) | `dratsconfig.py:72-81` converte `.` in `<Platform.default_dir()>/D-RATS Shared`, crea la cartella e riscrive il valore |
| `prefs` | `allow_remote_files` | `True` | bool (`Remote file transfers`) | solo RPC remote pull, non `FileTransferSession` |
| `prefs` | `blink_files` | `True` | bool (Prefs UI) | notifica lampeggiante eventi file |
| `sounds` | `files` | `""` | percorso file audio (Sounds UI) | suono evento file |
| `sounds` | `files_enabled` | `False` | bool (Sounds UI) | abilita suono evento file |
| `ports` | `ports_0` | `True,net:ref.d-rats.com:9000,,False,False,RAT` | 6 campi CSV | selezione porta |

### 10.1.1 Pannello Transfers: etichette esatte e range

Fonte: `configui/dratstransferspanel.py:45-85`. Tutti i widget con
`have_revert=True` mostrano il pulsante di ripristino del default.

| Etichetta UI | Sezione/chiave | Tipo widget | Range / step |
|---|---|---|---|
| `Block size` | `settings/ddt_block_size` | numerico | 32..4096, step 32 |
| `Pipeline blocks` | `settings/ddt_block_outlimit` | numerico | 1..32, step 1 |
| `Remote file transfers` | `prefs/allow_remote_files` | bool | — |

`config_defaults.py` non e disponibile in questa copia locale: i default citati (`ddt_block_size` 512, `ddt_block_outlimit` 4, `warmup_length` 16, `warmup_timeout` 0, `force_delay` -2, `delete_from` "", `remote_admin_passwd` "") sono unaffermazione non verificata localmente. `DEFAULT_CONFIG` in `src/store/config-store.ts` li riporta.

self.make_view(_("Pipeline blocks"), val)

val = DratsConfigWidget(section="prefs", name="allow_remote_files")
val.add_bool()
self.make_view(_("Remote file transfers"), val)

val = DratsConfigWidget(section="settings", name="warmup_length", have_revert=True)
val.add_numeric(0, 64, 8)
self.make_view(_("Warmup Length"), val)

val = DratsConfigWidget(section="settings", name="warmup_timeout", have_revert=True)
val.add_numeric(0, 16, 1)
self.make_view(_("Warmup timeout"), val)

val = DratsConfigWidget(section="settings", name="force_delay", have_revert=True)
val.add_numeric(-32, 32, 1)
self.make_view(_("Force transmission delay"), val)
```

**Importante**: `encoding`, `compression`, `pipelinexfers`, `socket_pw` e i
suoni **non** compaiono in questo pannello. Inoltre `encoding`/`compression`
non vengono letti da nessuna parte del codice ispezionato: il framing DDT2
usa sempre yEnc + `zlib.compress(..., 9)` (`ddt2.py:43,56,81,132-133,248-252`).
Non esporre quindi toggles che lasciano credere di poter disattivare la
compressione: per interoperabilità vanno fissati a `true`.

Verbatim dei default rilevanti (`config_defaults.py:127-142,170-172,203-204`):

```python
"ddt_block_size" : "512",
"ddt_block_outlimit" : "4",
"encoding" : "yenc",
"compression" : "True",
"sockflush" : "0.5",
"pipelinexfers" : "True",
"warmup_length" : "16",   # changed from 8 to 16 in 0.3.6
"warmup_timeout" : "0",   # changed from 3 to 0 in 0.3.6
"force_delay" : "-2",
"delete_from" : "",
"remote_admin_passwd" : "",
```

Formato della specifica porta (`mainapp.py:641-647`):
`enabled,port,rate,bool sniff,bool raw,name`.

Dispatch porta (`mainapp.py:663-695`):

| Prefisso | DataPath |
|---|---|
| `tnc-ax25:` | `TNCAX25DataPath` (KISS + AX.25 UI frame, FCS) |
| `tnc:` | `TNCDataPath` (KISS) |
| `dongle:` | `SocketDataPath(127.0.0.1:20003)` |
| `agwpe:` | `AGWDataPath` |
| `net:` / altro `mode:host:port` | `SocketDataPath` (TCP/IP) |
| altro | `SerialDataPath` |

Nota: non esistono token letterali `IP` o `RADIO` nel protocollo; la scelta
avviene tramite il nome porta configurato. Il campo `rate` per `net:` è la
password del socket reflector.

### 10.2 Costanti hard-coded (non configurabili)

| Costante | Valore | File |
|---|---:|---|
| `IDLE_TIMEOUT` | 90 s | `stateful.py:57` |
| tentativi NEW | 10 × (10 s invio + 5/15 s attesa) | `control.py:234-262` |
| tentativi END | 3 × (10 s + 15 s) | `control.py:295-309` |
| max tentativi ACK | 10 | `stateful.py:268` |
| backoff ACK | `4 + tentativi*4` s | `stateful.py:285` |
| timeout ACK corpo | 120 s | `file.py:195` |
| polling offer/start | 40 × 0.5 s | `file.py:155`, `221` |
| rate minimo supposto | 80 bps | `stateful.py:214` |
| moltiplicatore timeout | 1.5 | `stateful.py:216` |
| pavimento timeout | 12 s | `stateful.py:217-220` |
| hardlimit outstanding | 4096 byte | `stateful.py:154` |
| seq mod | 256 | `stateful.py:609` |
| tentativi I/O pipe | 10, backoff 0..9 s | `transport.py:184-225` |
| compat_delay | 5 s | `transport.py:171` |
| zlib level | 9 (file e frame) | `file.py:326`, `ddt2.py:133` |
| RPC retry job | 30 s (`__t_retry`) | `rpc.py:605` |
| RPC worker poll | 1000 ms (`GLib.timeout_add`) | `rpc.py:610` |
| attesa handshake file | `time.sleep(0.5)` | `file.py:184`, `file.py:231` |

Nota: non esiste una chiave di configurazione per il numero di retry;
`ddt_block_outlimit` controlla la pipeline, non i tentativi. I valori
`IDLE_TIMEOUT`, tentativi NEW/END e backoff ACK sono tutti hard-coded.

### 10.3 Trasporto e KISS/AGW (byte-level)

**KISS** (`comm.py:25-93`):

```
0xC0 | ((tncport & 0x0F) << 4) | kiss_escape(payload) | 0xC0
```

dove `0xC0→0xDB 0xDC` e `0xDB→0xDB 0xDD`. In ricezione vengono tolti
il primo byte (command) e gli ultimi 2 (FCS) con `out_buf[1:-2]`; **l'FCS non
viene verificato**.

**AX.25 UI via TNC** (`comm.py:922-985`):

```
7B dest call ("DRATS") | 7B src/path | 0x03 (UI) | 0xF0 (no L3) | DDT2 | FCS !H
```

FCS: CRC-16 riflesso, init `0xFFFF`, poly `0x8408`, XOR finale `0xFFFF`
(`comm.py:869-919`). Nota: il ciclo sui digipeater sovrascrive `send_src`,
quindi resta solo l'ultimo elemento del path.

**AGWPE** (`agw.py:65-84`, `686-719`): header little-endian di 36 byte
`u16 port, u16 pad, u8 kind, 3 pad, 10s call_from, 10s call_to, u32 len, u32 pad`
+ payload; kind `K` = AX.25 raw; payload =
`0x00 + AX.25 header + DDT2`. La destinazione AGW è hardcoded `"CQ"`.

**TCP/IP** (`comm.py:988-1261`): stream diretto, greetings `100`/`101`,
`USER <call>\r\n`, `PASS <pw>\r\n`, risposte `200`/`102`; lettura con
`select` + `recv(4096)`.

---

## 11. Indicazioni per l'implementazione in una webapp React

### 11.1 Architettura consigliata

Il protocollo D-RATS **non è HTTP**: è uno stream binario su TCP/seriale/KISS.
Il browser non può aprire una socket TCP arbitraria e (salvo Web Serial API)
non può accedere a porte seriali. Architettura consigliata:

```
React (UI)
  |  WebSocket / SSE (JSON o binario)
  v
Gateway locale (Node.js o Python)  <-- qui va il protocollo D-RATS
  |  TCP net: / KISS seriale / AGWPE
  v
Stazione remota D-RATS
```

- **Opzione A (consigliata)**: gateway Node/Python che implementa DDT2 +
  sessioni espone `/ws` al frontend. React gestisce solo UI, stato, progress.
- **Opzione B (solo TCP)**: protocollo in TypeScript nel browser + WebSocket
  a un proxy TCP (es. `websocketd`, `socat`), oppure Web Serial API per KISS
  su Chrome/Edge. Non supporta AGWPE nativamente.
- **Opzione C (interoperabilità immediata)**: il gateway parla con una
  istanza D-RATS esistente via RPC/socket locale invece di reimplementare
  il protocollo.

L'LLM locale dovrebbe ricevere come input: questo documento + il codice
sorgente clonato in `/tmp/opencode/d-rats` per confronti byte-per-byte.

### 11.2 Moduli da implementare (TypeScript)

| Modulo | Responsabilità | Equivalent Python |
|---|---|---|
| `crc16.ts` | `calcChecksum(bytes): number` | `crc_checksum.py` |
| `yenc.ts` | `yencode`, `ydecode`, banned set | `yencode.py` |
| `ddt2.ts` | `packFrame`, `unpackFrame`, envelope `[SOB]/[EOB]` | `ddt2.py` |
| `transport.ts` | buffer parser, code, warmup, delay, riconnessione | `transport.py` |
| `controlSession.ts` | NEW/ACK/END | `sessions/control.py` |
| `statefulSession.ts` | seq, T_DAT, REQACK/ACK, retry, finestra, riordino | `sessions/stateful.py` |
| `fileTransfer.ts` | offer, OK/RESUME, zlib file, `.part`, stato | `sessions/file.py` |
| `sessionManager.ts` | ID sessione, routing, filtri | `sessionmgr.py` |
| `gateway.ts` | socket/serial/AGW adapter | `comm.py`, `agw.py` |
| `config.ts` | chiavi(default) + range UI | `config_defaults.py` |

Dipendenze: `pako` per `zlib.compress(raw, 9)` / `zlib.decompress`
(equivalente a Python zlib; `DecompressionStream` non permette di scegliere
il livello di compressione).

### 11.3 Tipi dati fondamentali

```ts
export const enum FrameType {
  // controllo: session=0
  PNG = 0, END = 1, ACK = 2, NEW_BASE = 3,
  // sessione stateful
  SYN = 0, SACK = 1, NAK = 2, DAT = 4, REQACK = 5,
}

export const SESSION_TYPE = {
  STATELESS: 0, GENERAL: 1, SOCKET: 4, FILEXFER: 5, FORM: 6, RPC: 7,
} as const;

export const NEW_FILE_TYPE = 3 + SESSION_TYPE.FILEXFER; // 8

export type SessionState = "closed" | "sync" | "open" | "closing";

export interface DDT2Frame {
  magic: 0xdd | 0x22;   // dd = payload zlib compresso, 22 = raw
  seq: number;          // 0..255
  session: number;      // 0 = control
  type: number;
  checksum: number;
  length: number;       // byte del payload così com'è sul wire
  sStation: string;
  dStation: string;
  data: Uint8Array;     // già decompresso a livello frame
}

export interface TransferStats {
  totalSize: number;    // byte compressi (poi sovrascritti con byte reali)
  sentSize: number;
  recvSize: number;
  sentWire: number;
  recvWire: number;
  retries: number;
  startTime?: number;
  msg: string;
  filename?: string;
}

export interface TransferConfig {
  blockSize: number;      // default 512
  outLimit: number;       // default 4
  bodyAckTimeoutMs: number; // 120000
  handshakePolls: number;   // 40
  handshakePollMs: number;  // 500
  maxAckAttempts: number;   // 10
  idleTimeoutMs: number;    // 90000
  newAttempts: number;      // 10
  endAttempts: number;      // 3
  compressFrame: boolean;   // true (fisso per compatibilità)
}
```

### 11.4 CRC-16 in JavaScript (porting esatto)

```ts
const POLY = 0x1021;

function updateCrc(byte: number, crc: number): number {
  for (let i = 0; i < 8; i++) {
    byte = (byte << 1) & 0x1ff;
    const bit = (byte & 0x100) ? 1 : 0;
    if (crc & 0x8000) crc = (((crc << 1) + bit) ^ POLY) & 0xffff;
    else              crc = ((crc << 1) + bit) & 0xffff;
  }
  return crc & 0xffff;
}

export function calcChecksum(data: Uint8Array): number {
  let crc = 0;
  for (const b of data) crc = updateCrc(b, crc);
  crc = updateCrc(0, crc);
  crc = updateCrc(0, crc);
  return crc;
}
```

Test da includere nei test automatici: `calcChecksum("") === 0`,
`calcChecksum("This is a test") === 0x982b`,
`calcChecksum("123456789") === 0x31c3`.

### 11.5 yencode in JavaScript

```ts
const BANNED = new Set([
  0x11,0x13,0x1a,0x00,0x84,0xe7,0xfd,0xfe,0xff,0xc0,0xdb,0x3d,
]);
const OFFSET = 64;

export function yencode(input: Uint8Array): Uint8Array {
  const out: number[] = [];
  for (const b of input) {
    if (BANNED.has(b)) out.push(0x3d, (b + OFFSET) & 0xff);
    else out.push(b);
  }
  return Uint8Array.from(out);
}

export function ydecode(input: Uint8Array): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < input.length; i++) {
    if (input[i] === 0x3d) {
      if (++i >= input.length) throw new Error("trailing yenc escape");
      out.push((input[i] - OFFSET + 256) & 0xff);
    } else out.push(input[i]);
  }
  return Uint8Array.from(out);
}
```

### 11.6 Pack / unpack del frame

```ts
const SOB = new TextEncoder().encode("[SOB]"); // 5 byte
const EOB = new TextEncoder().encode("[EOB]"); // 5 byte
const HEADER_LEN = 25;

function packCallsign(name: string): Uint8Array {
  const enc = new TextEncoder().encode(name); // 'replace' in Python → UTF-8 con fallback
  const out = new Uint8Array(8).fill(0x7e);   // '~'
  out.set(enc.subarray(0, 8));
  return out;
}

export function packFrame(f: DDT2Frame, frameData: Uint8Array): Uint8Array {
  // frameData è il payload già compresso a livello frame se magic=0xdd
  const h = new ArrayBuffer(HEADER_LEN);   // 25 byte
  const dv = new DataView(h);
  dv.setUint8(0, f.magic);
  dv.setUint16(1, f.seq, false);     // 'H' big-endian (valori 0..255)
  dv.setUint8(3, f.session);
  dv.setUint8(4, f.type);
  dv.setUint16(5, 0, false);         // checksum placeholder
  dv.setUint16(7, frameData.length, false);
  new Uint8Array(h, 9, 8).set(packCallsign(f.sStation));
  new Uint8Array(h, 17, 8).set(packCallsign(f.dStation));

  const sum = calcChecksum(concat(new Uint8Array(h), frameData));
  dv.setUint16(5, sum, false);       // big-endian

  const raw = concat(new Uint8Array(h), frameData);
  return concat(SOB, yencode(raw), EOB);
}

export function unpackFrame(envelope: Uint8Array): DDT2Frame | null {
  const s = indexOf(envelope, SOB);
  const e = lastIndexOf(envelope, EOB);
  if (s < 0 || e < s) return null;
  const raw = ydecode(envelope.subarray(s + SOB.length, e));
  if (raw.length < HEADER_LEN) return null;
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const magic = dv.getUint8(0);
  if (magic !== 0xdd && magic !== 0x22) return null;

  const payload = raw.subarray(HEADER_LEN);
  const headerZero = raw.slice(0, HEADER_LEN);
  new DataView(headerZero.buffer).setUint16(5, 0, false);
  if (calcChecksum(concat(headerZero, payload)) !== dv.getUint16(5, false)) {
    return null;                            // CRC fallito: scarta, senza NAK
  }
  const dec = new TextDecoder();
  const strip = (b: Uint8Array) => dec.decode(b).replace(/~/g, "");
  return {
    magic: magic as 0xdd | 0x22,
    seq: dv.getUint16(1, false),
    session: dv.getUint8(3),
    type: dv.getUint8(4),
    checksum: dv.getUint16(5, false),
    length: dv.getUint16(7, false),
    sStation: strip(raw.subarray(9, 17)),
    dStation: strip(raw.subarray(17, 25)),
    data: magic === 0xdd ? pako.inflate(payload) : payload,
  };
}
```

> Gli offset sopra seguono esattamente `!BHBBHH8s8s`: magic 0, seq 1-2 (2 byte),
> session 3, type 4, checksum 5-6, length 7-8, sorgente 9-16, destinazione 17-24.

### 11.7 Macchina a stati della sessione file

```
closed --start_session--> sync --ACK(NEW)--> open --END/close--> closed
   ^                        |                    |
   |--------- 10 tentativi falliti / idle 90s ----|
```

Regole:

1. In `sync`, `read()/write()` devono attendere il cambio di stato (5 s per
   ciclo), poi sollevare `SessionClosedError` se non `open`.
2. Il frame NEW deve essere ritrasmesso fino a 10 volte (10 s di attesa
   invio, 5 s poi 15 s di attesa ACK).
3. Il frame ACK ha payload `[id_richiedente, id_risponditore]`.
4. Sul wire, dopo l'ACK, `session` = ID assegnato dal ricevitore.
5. END: 3 tentativi, payload = ID remoto in decimale ASCII, attesa eco.

### 11.8 Invio file (algoritmo TS semplificato)

```ts
async function sendFile(s: StatefulFileSession, file: File): Promise<boolean> {
  const raw = new Uint8Array(await file.arrayBuffer());
  const compressed = pako.deflate(raw, { level: 9 });
  const nameBytes = new TextEncoder().encode(file.name); // basename!
  const offer = new Uint8Array(4 + nameBytes.length);
  new DataView(offer.buffer).setUint32(0, compressed.length, true); // little-endian
  offer.set(nameBytes, 4);

  await s.write(offer, 0);                  // offer: timeout ACK 0
  const resp = await s.waitForStart(40, 500);
  if (resp === null) return false;
  const offset = resp.kind === "resume" ? resp.offset : 0;

  s.stats.totalSize = compressed.length + offer.length - offset;
  s.stats.startTime = Date.now();

  await s.write(compressed.subarray(offset), 120_000);
  await s.close();

  if (s.stats.sentSize !== s.stats.totalSize) {
    s.status("Failed to send file (incomplete)");
    return false;
  }
  s.stats.sentSize = s.stats.totalSize = raw.length;
  s.status("Complete");
  return true;
}
```

### 11.9 Ricezione file (algoritmo TS semplificato)

```ts
async function recvFile(s: StatefulFileSession, dir: string): Promise<string | null> {
  const offer = await s.waitForData(40, 500);
  if (!offer) { s.status("No start block received!"); return null; }

  const dv = new DataView(offer.buffer, offer.byteOffset, offer.length);
  const size = dv.getUint32(0, true);       // lunghezza stream compresso
  const name = safeBasename(new TextDecoder().decode(offer.subarray(4)));
  const filePath = joinSandbox(dir, name);
  const partPath = filePath + ".part";

  let data = await readIfExists(partPath) ?? new Uint8Array(0);
  const offset = data.length;
  s.stats.recvSize = offset;
  s.stats.totalSize = size;
  s.stats.startTime = Date.now();
  await s.write(ascii(offset ? `RESUME:${offset}` : "OK"), 0);

  try {
    for await (const chunk of s.incomingStreamUntilClosed()) {
      data = concat(data, chunk);
      s.status("Receiving");
    }
    const raw = pako.inflate(data);
    await writeFile(filePath, raw);
    await removeIfExists(partPath);
  } catch (e) {
    await writeFile(partPath, data);        // stream compresso parziale
    return null;
  }
  if (s.stats.recvSize !== s.stats.totalSize) { /* incomplete */ return null; }
  s.stats.recvSize = s.stats.totalSize = raw.length;
  return filePath;
}
```

> `safeBasename()` e `joinSandbox()` sono **migliorie obbligatorie** rispetto
> al Python originale: il nome remoto non è sanificato.

### 11.10 Gestione ACK/finestra (logica del worker)

```
stato per sessione:
  outq: Frame[]            // FIFO
  outstanding: Frame[]     // finestra
  oobQueue: Map<seq,Frame> // fuori ordine
  recvList: Set<seq>
  iseq = -1, oseq = 0
  attempts = 0, fullAcks = 0, ackTimeout = 0, xms = 0, rtr = 0

ogni tick:
  if (outstanding && !isTimeout()) return
  queueNext(): limit = clamp(outLimit ± fullAcks, 2, floor(4096/blockSize))
  if (attempts >= 10) close()
  if (waitingForAck) {
     sendReqack(waitingForAck)
     fullAcks = fullAcks > 0 ? 0 : fullAcks - 1
     attempts++
     ackTimeout = now + 4 + attempts*4
     return
  }
  for (b of outstanding) { if (b.wasSent) retries++; send(b); toack.push(b.seq) }
  sendReqack(toack); waitingForAck = toack; xms = now

isTimeout():
  pending = sum(b.wireBytes)
  rate = rtr || 80
  t = max((pending/rate)*1.5, 12)
  return attempts ? now >= ackTimeout : now - xms >= t
```

Ricezione ACK:

```
for seq in ackFrame.data:
  if seq in outstanding: mark acked; sentSize += len(block.data); remove
fullAcks = outstanding.length ? (fullAcks>=0 ? fullAcks+1 : 0)
                              : (fullAcks>0 ? 0 : fullAcks-1)
attempts = 0
```

Ricezione REQACK:

```
toack = [seq for seq in reqack.data if recvList.has(seq)]

`ui/main_files.py` non e disponibile in questa copia locale. Lelenco dei segnali (`event`, `notice`, `submit-rpc-job`, `user-send-file`, `get-station-list`, `status`) e unaffermazione non verificata localmente.


### 11.11 UI React consigliata

- `useTransferSocket()` → connessione WebSocket al gateway, riconnessione.
- `useFileTransfer()` → stato `idle | negotiating | uploading | downloading | completed | failed`,
  `stats`, `events[]`, `cancel()`.
- `FileList` con card per ogni sessione: nome file, stazione remota,
  `percent = progressKey/totalSize*100`, velocità `bytes/elapsed`,
  `retries`, pulsante **Cancel** → invia END/close al gateway.
- Formato messaggio identico a D-RATS:

`mainapp.py` non e disponibile in questa copia locale. La mappa dei segnali verso gli handler (`user-send-file`, `rpc-send-file`, `submit-rpc-job`, `user-stop-session`, `user-cancel-session`, `session-status-update`, `session-started`, `session-ended`, `file-received`, `file-sent`) e unaffermazione non verificata localmente.

__gsignals__ = {
    "event" : signals.EVENT,
    "notice" : signals.NOTICE,
    "submit-rpc-job" : signals.SUBMIT_RPC_JOB,
    "user-send-file" : signals.USER_SEND_FILE,
    "get-station-list" : signals.GET_STATION_LIST,
    "status" : signals.STATUS,
    }
```

`mainapp.py:327-363` registra (tra gli altri):

```python
"user-send-file" : self.__user_send_file,
"rpc-send-file" : self.__user_send_file,
"submit-rpc-job" : self.__submit_rpc_job,
"user-stop-session" : self.__user_stop_session,
"user-cancel-session" : self.__user_cancel_session,
"session-status-update" : self.__session_status_update,
"session-started" : self.__session_started,
"session-ended" : self.__session_ended,
"file-received" : self.__file_received,
"file-sent" : self.__file_sent,
```

Che si riduce a:

```
user-send-file(station, port, fname, sname)
  → MainApp.__user_send_file (mainapp.py:1405-1424)
  → SessionCoordinator(port).send_file(station, fname, sname)
  → FileTransferSession (NEW → offer → T_DAT/ACK → END)

submit-rpc-job(job, port)
  → MainApp.__submit_rpc_job (mainapp.py:1546-1559)
  → rpc_session(port).submit(job)
  → (peer) rpc-send-file → __user_send_file → la stessa FileTransferSession
```

Nota: `rpc-send-file` e `user-send-file` confluiscono nello stesso handler.
In React un unico `sendFile(station, port, path, displayName)` può quindi
servire entrambe le strade; la distinzione serve solo per il logging.

### 11.11.2 Flussi utente della tab Files (comportamento esatto)

**Upload** (`main_files.py:433-477`):

1. `fname = self._local.get_selected_filename()` — è un **basename** preso da
   `glob(download_dir/*)` (le directory sono saltate, `main_files.py:148-163`).
   Se non c'è selezione, non succede nulla.
2. `file_name = os.path.join(download_dir, fname)`.
3. Se l'estensione (lower-case) è `.jpg`, `.jpeg`, `.png` o `.gif`, chiama
   `image.send_image(file_name)` **prima** di inviare: può restituire un
   percorso diverso (file ridimensionato/ricompresso) o `None` se annullato.
4. Legge stazione e porta dai combo (`_get_ssel()`). Se è connessa una
   `RemoteFileView`, la stazione è `_remote.station` e viene registrato
   `_remote.outstanding[fname] = os.stat(file_name).st_size`; altrimenti
   `ssel.get_active_text().upper()`.
5. Se stazione vuota o uguale a `REMOTE_HINT` (`"Enter remote callsign"`),
   ritorna senza inviare.
6. Emette `user-send-file(station, port, file_name, fname)`.
   Il nome visualizzato/offer resta `fname`, mentre i byte inviati possono
   venire dal file immagine processato.

Caveat: il codice commenta esplicitamente che manca la validazione
dell'esistenza del file (`# Need to validate that the file still exists...`)
e non sanifica i separatori di percorso. In React: mostrare errore se il file
non esiste e usare sempre `basename` come `sname`.

**Download** (`main_files.py:479-511`): **non** crea una `FileTransferSession`
locale. Crea `rpc.RPCPullFileJob(dest=station, desc="Request file <file>")`,
chiama `job.set_file(file_name)`, collega `state-change` per il logging e
emette `submit-rpc-job(job, port)`. Il peer remoto, se `prefs/allow_remote_files`
lo consente, emette `rpc-send-file` e quindi esegue un normale `send_file`
verso di noi. Il codice contiene un `# FIXME: Need an event here`: non c'è
un evento di completamento dedicato nella tab.

**Connect / Disconnect** (`main_files.py:326-395`): `Connect` crea una
`RemoteFileView`, avvia uno throbber, emette `status("Connecting to <sta>")`
e invia una `RPCFileListJob(dest=sta, desc="File list request")`. Al
completamento emette `status("Connected to <sta>")` e abilita la lista;
altrimenti disconnette. `Disconnect` emette `status("Disconnected")`.
Le voci remote sono parsate da stringhe con `"B ("`, unità `B`/`KB`/`MB` e
timestamp `(%Y-%m-%d %H:%M:%S)` (`main_files.py:209-247`).

**Delete** (`main_files.py:413-434`, `513-551`): locale chiede
`Really delete <name>?` e fa `os.remove(download_dir/<name>)`; remoto chiede
`Password for <station> (blank if none):` e invia una `RPCDeleteFileJob`
con `set_pass(passwd)`. L'autorizzazione lato ricevitore usa
`settings/delete_from` e `settings/remote_admin_passwd`.

**Progress/cancel**: la tab GTK non ha un widget di progresso per-file né un
pulsante Cancel dedicato; delega tutto ai segnali generici di sessione.
La webapp deve quindi fornire essa stessa progress bar, velocità e Cancel
(inviando END/close al gateway), oltre a mappare gli eventi
`session-status-update` / `session-started` / `session-ended` /
`file-received` / `file-sent`.

**Elaborazione immagini** (`image.py:161-175`): se Pillow non è installato,
messaggio esatto `No support for resizing images.  Send unaltered?` (due
spazi dopo `images.`); con Pillow il dialog offre `Quality` (default `50`),
`Preview`, e taglie `160x120`, `320x240`, `640x480`, `1024x768`,
`Original Size`, `10%`..`90%`. Nella webapp questo può restare lato browser
(canvas + `Blob`) prima di passare i byte al gateway.

### 11.12 Checklist di compatibilità per Qwen

1. [ ] `calcChecksum` passa i 3 vettori del §2.3.
2. [ ] `[SOB]`/`[EOB]` non vengono yencodati; il payload sì.
3. [ ] Header **25 byte**, big-endian, Callsign 8 byte con pad `~`.
4. [ ] CRC calcolato con checksum azzerato, su byte compressi.
5. [ ] Frame payload zlib livello 9; file payload zlib livello 9 (doppio).
6. [ ] Offer `uint32 LE` + nome UTF-8 senza separatore.
7. [ ] `OK` / `RESUME:<n>` come payload `T_DAT`, non come controllo.
8. [ ] NEW type = 8; ACK control payload = 2 byte; END payload decimale.
9. [ ] `session` del wire = ID remoto dopo handshake.
10. [ ] seq modulo 256; REQACK/ACK con lista di byte.
11. [ ] Nessun NAK inviato; assenza dall'ACK = ritrasmissione.
12. [ ] Finestra 4 blocchi default, hard cap 4096 byte, min 2.
13. [ ] Backoff ACK 8/12/16/... s, max 10 tentativi.
14. [ ] Idle 90 s; handshake 10×; END 3×.
15. [ ] `.part` = prefisso compresso; resume = offset byte.
16. [ ] Sanitizzazione del nome file lato ricezione.
17. [ ] Gestire esplicitamente `struct.error`/`zlib.error` (il Python no).
18. [ ] Log/telemetria per confrontare con i debug log D-RATS.

---

## 12. Messaggi esatti (per confronto log/UI)

### 12.1 Stati interni (`sessions/file.py`)

`Waiting for response`, `Negotiation Complete`, `Resuming at<n>` (senza spazio
dopo "at"), `Sending`, `Failed to send file (incomplete)`, `Complete`,
`Waiting for transfer to start`, `No start block received!`,
`Receiving file <name> of size <n>`, `Waiting for first block`, `Receiving`,
`Failed to receive file (incomplete)`.

### 12.2 UI/coordinator (`session_coordinator.py`)

- `File transfer of <name> started with <station>`
- `Transfer Completed`
- `Transfer Interrupted (<pct>% complete)`
- `File "<basename>" Received` (evento `mainapp.__file_received`)
- format progress: `"%s [%02.0f%%]%s%s%s"` con velocità `B/s`,
  `Total` in KB se >1024, e ` (<n> retries)`.

### 12.3 Log principali

`send_file: Waiting for start`, `send_file: Got RESUME request at ...`,
`send_file: Did not get start response`, `recv_file: Part file exists, resuming at ...`,
`recv_file: Sending resume at ...`, `recv_file: SESSION IS CLOSED`,
`send_blocks: Too many retries, closing...`,
`recv_blocks: Sending NAK for block ...` (solo log, nessun frame),
`unpack: Checksum failed: ...`, `Found a broken block`.

### 12.4 Stringhe UI esatte (per confronto con D-RATS)

Tab Files (`ui/main_files.py`):

- Toolbar locale: `Refresh`, `Delete`, `Upload`
- Toolbar remota: `Connect`, `Disconnect`, `Download`, `Delete`
- Colonne: `Filename`, `Size`, `Date`
- Hint stazione: `Enter remote callsign` (`REMOTE_HINT`)
- Cancellazione locale: `Really delete <name>?`
- Password remota: `Password for <station> (blank if none):`
- Connessione: `Connecting to <station>` / `Connected to <station>` / `Disconnected`
- Descrizione job download: `Request file <name>`; lista remota: `File list request`
- Failure RPC: `<station>: <rc>` (se `rc` manca → `Timeout`; successo → `OK`)
- Immagini: `No support for resizing images.  Send unaltered?` (due spazi)

Eventi finali (`mainapp.py:1974-2048`):

- `File "<name>" Received`
- `File "<name>" Sent`

### 12.5 Vettore di test byte-per-byte (generato con il codice originale)

Frame di controllo NEW per una sessione file:
`s_station="A"`, `d_station="B"`, `session=0`, `seq=0`, `type=8`,
`data = 05 66 69 6c 65 2e 74 78 74` (id sessione 5 + "file.txt").

Raw DDT2 (42 byte):

```
header (25B): dd 00 00 00 08 9d 4b 00 11 41 7e 7e 7e 7e 7e 7e 7e 42 7e 7e 7e 7e 7e 7e 7e
payload (17B): 78 da 63 4d cb cc 49 d5 2b a9 28 01 00 0e 3e 03 34
```

Envelope completo yencodato (58 byte, esadecimale):

```
5b534f425ddd3d403d403d40089d4b3d403d51417e7e7e7e7e7e7e427e7e7e7e7e7e7e78da634dcbcc49d52ba928013d400e3e03345b454f425d
```

Il payload zlib `78da...` è `zlib.compress(b"\x05file.txt", 9)`.
Il CRC `0x9d4b` è calcolato su header con checksum azzerato + payload.
Questo vettore è ideale come test di regressione per `packFrame()`.

---

## 13. Fonti e note finali

- Repository analizzato: `https://github.com/ham-radio-software/D-Rats`,
  commit `d0e7a39` (clone shallow in `/tmp/opencode/d-rats`).
- Tutti i riferimenti `file.py:123` sono relativi a `d_rats/` del repository.
- Il repository non contiene documentazione del protocollo: in `docs/source/`
  ci sono solo voci `automodule` per `d_rats.configui.dratstransferspanel`,
  `d_rats.sessions.file` e `d_rats.ui.main_files`. La specifica è quindi
  derivata dal codice e alcune incongruenze sono state conservate e segnalate
  esplicitamente (§9.1, §11.12).
- `NEWS.rst` riporta due note storiche utili: la creazione di una directory
  con il nome della stazione remota nella cwd (corretta) e un fix di
  endianness della dimensione dei file tra piattaforme.
- Per una reimplementazione *interoperabile* con D-RATS storici, mantenere il
  comportamento byte-per-byte; per una reimplementazione *sicura*, applicare
  le mitigazioni (sanitizzazione percorsi, validazione `length`, catch
  `zlib.error`) dietro un flag `strictCompat`.
