#!/bin/bash
set -u
cd "$1"
echo 01 > serial
for kind in rsa ec; do
  if [ $kind = rsa ]; then G="-algorithm RSA -pkeyopt rsa_keygen_bits:2048"; else G="-algorithm EC -pkeyopt ec_paramgen_curve:secp384r1"; fi
  openssl genpkey $G -out $kind-ca.key 2>/dev/null; openssl genpkey $G -out $kind-tsa.key 2>/dev/null
  openssl req -x509 -key $kind-ca.key -out $kind-ca.pem -subj "/CN=Test $kind TSA CA" -days 3650 -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign,cRLSign"
  openssl req -new -key $kind-tsa.key -out $kind-tsa.csr -subj "/CN=Test $kind TSA"
  openssl x509 -req -in $kind-tsa.csr -CA $kind-ca.pem -CAkey $kind-ca.key -CAcreateserial -out $kind-tsa.pem -days 3650 -extfile ext.cnf -extensions tsa 2>/dev/null
  printf 'vt-vote-block/1\nelection-1\n3\nballot-1\nbafkreifixture' > data.txt
  openssl ts -query -data data.txt -sha256 -cert -out $kind.tsq
  openssl ts -reply -config ts.cnf -queryfile $kind.tsq -signer $kind-tsa.pem -inkey $kind-tsa.key -out $kind.tsr 2>/dev/null
  openssl ts -reply -in $kind.tsr -token_out -out $kind.tst 2>/dev/null
  echo "$kind: $(openssl ts -verify -in $kind.tsr -queryfile $kind.tsq -CAfile $kind-ca.pem -untrusted $kind-tsa.pem 2>/dev/null | tail -1)"
done
